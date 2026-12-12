ALTER TABLE public.withdrawal_requests
  ADD COLUMN IF NOT EXISTS balance_held boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS balance_debited numeric NOT NULL DEFAULT 0;

WITH candidates AS (
  SELECT
    w.id AS withdrawal_id,
    bt.id AS transaction_id,
    ABS(bt.amount) AS amount_debited,
    ROW_NUMBER() OVER (PARTITION BY w.id ORDER BY ABS(EXTRACT(EPOCH FROM (bt.created_at - w.created_at))), bt.id) AS request_rank,
    ROW_NUMBER() OVER (PARTITION BY bt.id ORDER BY ABS(EXTRACT(EPOCH FROM (bt.created_at - w.created_at))), w.id) AS transaction_rank
  FROM public.withdrawal_requests w
  JOIN public.profiles p ON p.user_id = w.user_id
  JOIN public.balance_transactions bt
    ON bt.profile_id = p.id
   AND bt.transaction_type = 'withdrawal_request'
   AND bt.amount < 0
   AND bt.created_at BETWEEN w.created_at - interval '2 seconds' AND w.created_at + interval '2 seconds'
   AND position('Withdrawal to ' || w.upi_id || ' | Fee ' in bt.note) = 1
   AND substring(bt.note from 'Net ₹([0-9]+([.][0-9]+)?)')::numeric = w.amount
  WHERE w.status = 'pending'
), backed_requests AS (
  SELECT withdrawal_id, amount_debited
  FROM candidates
  WHERE request_rank = 1 AND transaction_rank = 1
)
UPDATE public.withdrawal_requests w
SET balance_held = true, balance_debited = b.amount_debited
FROM backed_requests b
WHERE w.id = b.withdrawal_id;

CREATE OR REPLACE FUNCTION public.request_withdrawal(_amount numeric, _upi_id text, _account_holder text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  me public.profiles%ROWTYPE;
  new_id uuid;
  vip_tier text;
  fee_pct numeric;
  fee_amt numeric;
  net_amt numeric;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_authenticated');
  END IF;
  IF _amount IS NULL OR _amount < 50 OR _amount::text IN ('NaN', 'Infinity', '-Infinity') THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'min_amount_50');
  END IF;

  SELECT * INTO me FROM public.profiles WHERE user_id = auth.uid() FOR UPDATE;
  IF me.id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'no_profile');
  END IF;
  IF me.balance < _amount THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'insufficient_balance');
  END IF;

  SELECT tier INTO vip_tier FROM public.vip_subscriptions
  WHERE user_id = auth.uid() AND status = 'active' AND expires_at > now()
  ORDER BY expires_at DESC LIMIT 1;

  fee_pct := CASE vip_tier WHEN 'gold' THEN 0 WHEN 'silver' THEN 2.5 WHEN 'bronze' THEN 4 ELSE 5 END;
  fee_amt := ROUND(_amount * fee_pct / 100.0, 2);
  net_amt := _amount - fee_amt;

  PERFORM set_config('app.bypass_profile_guard', 'on', true);
  UPDATE public.profiles SET balance = balance - _amount WHERE id = me.id;
  PERFORM set_config('app.bypass_profile_guard', 'off', true);

  INSERT INTO public.balance_transactions (profile_id, admin_id, amount, previous_balance, new_balance, transaction_type, note)
  VALUES (me.id, me.user_id, -_amount, me.balance, me.balance - _amount, 'withdrawal_request',
          'Withdrawal to ' || _upi_id || ' | Fee ' || fee_pct || '% (₹' || fee_amt || ') | Net ₹' || net_amt);

  INSERT INTO public.withdrawal_requests (user_id, amount, upi_id, account_holder, balance_held, balance_debited)
  VALUES (auth.uid(), net_amt, _upi_id, _account_holder, true, _amount)
  RETURNING id INTO new_id;

  RETURN jsonb_build_object('ok', true, 'id', new_id, 'fee_pct', fee_pct,
    'fee_amount', fee_amt, 'net_amount', net_amt);
END;
$function$;

CREATE OR REPLACE FUNCTION public.reject_withdrawal_request(_withdrawal_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  w public.withdrawal_requests%ROWTYPE;
  me public.profiles%ROWTYPE;
  refund_amount numeric := 0;
BEGIN
  IF auth.uid() IS NULL OR NOT public.has_role(auth.uid(), 'admin'::app_role) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_admin');
  END IF;

  SELECT * INTO w FROM public.withdrawal_requests WHERE id = _withdrawal_id FOR UPDATE;
  IF w.id IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_found'); END IF;
  IF w.status <> 'pending' THEN RETURN jsonb_build_object('ok', false, 'reason', 'invalid_state'); END IF;

  IF w.balance_held AND w.balance_debited > 0 THEN
    SELECT * INTO me FROM public.profiles WHERE user_id = w.user_id FOR UPDATE;
    IF me.id IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'profile_not_found'); END IF;
    refund_amount := w.balance_debited;

    PERFORM set_config('app.bypass_profile_guard', 'on', true);
    UPDATE public.profiles SET balance = balance + refund_amount WHERE id = me.id;
    PERFORM set_config('app.bypass_profile_guard', 'off', true);

    INSERT INTO public.balance_transactions (profile_id, admin_id, amount, previous_balance, new_balance, transaction_type, note)
    VALUES (me.id, auth.uid(), refund_amount, me.balance, me.balance + refund_amount,
      'withdrawal_refund', 'Withdrawal rejected, ₹' || refund_amount || ' refunded');
  END IF;

  UPDATE public.withdrawal_requests
  SET status = 'rejected', admin_note = 'Rejected by admin', balance_held = false, updated_at = now()
  WHERE id = w.id;

  RETURN jsonb_build_object('ok', true, 'refunded', refund_amount > 0, 'refund_amount', refund_amount);
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.reject_withdrawal_request(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reject_withdrawal_request(uuid) TO authenticated;
REVOKE INSERT ON public.withdrawal_requests FROM PUBLIC, anon, authenticated;
DROP POLICY IF EXISTS "Users create own withdrawals" ON public.withdrawal_requests;

CREATE OR REPLACE FUNCTION public.prevent_unpaid_featured_listing()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $function$
BEGIN
  IF current_user IN ('anon', 'authenticated')
     AND NOT public.has_role(auth.uid(), 'admin'::app_role)
     AND ((TG_OP = 'INSERT' AND NEW.featured_until IS NOT NULL)
       OR (TG_OP = 'UPDATE' AND NEW.featured_until IS DISTINCT FROM OLD.featured_until)) THEN
    RAISE EXCEPTION 'Featured placement must be purchased or earned through the approved boost flow';
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.prevent_unpaid_featured_listing() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS prevent_unpaid_featured_listing ON public.id_listings;
CREATE TRIGGER prevent_unpaid_featured_listing
BEFORE INSERT OR UPDATE OF featured_until ON public.id_listings
FOR EACH ROW EXECUTE FUNCTION public.prevent_unpaid_featured_listing();

DROP POLICY IF EXISTS "Users create own vip subs" ON public.vip_subscriptions;
REVOKE INSERT ON public.vip_subscriptions FROM PUBLIC, anon, authenticated;

DROP POLICY IF EXISTS "Users can create purchases" ON public.purchases;
REVOKE INSERT ON public.purchases FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.confirm_purchase(_purchase_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  p public.purchases%ROWTYPE;
  l public.id_listings%ROWTYPE;
  sp public.profiles%ROWTYPE;
  price numeric;
  fee numeric;
  net numeric;
BEGIN
  IF auth.uid() IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_authenticated'); END IF;
  SELECT * INTO p FROM public.purchases WHERE id = _purchase_id FOR UPDATE;
  IF p.id IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_found'); END IF;
  IF p.buyer_id <> auth.uid() THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_buyer'); END IF;
  IF p.status NOT IN ('pending_delivery', 'delivered') THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_state');
  END IF;

  SELECT * INTO l FROM public.id_listings WHERE id = p.listing_id;
  IF l.id IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'listing_not_found'); END IF;
  IF l.seller_id = auth.uid() THEN RETURN jsonb_build_object('ok', false, 'reason', 'own_listing'); END IF;
  price := l.price;
  fee := ROUND(price * 0.05, 2);
  net := price - fee;

  PERFORM set_config('app.bypass_profile_guard', 'on', true);
  IF l.seller_id IS NOT NULL THEN
    SELECT * INTO sp FROM public.profiles WHERE user_id = l.seller_id FOR UPDATE;
    UPDATE public.profiles SET balance = balance + net WHERE id = sp.id;
    INSERT INTO public.balance_transactions (profile_id, admin_id, amount, previous_balance, new_balance, transaction_type, note)
    VALUES (sp.id, auth.uid(), net, sp.balance, sp.balance + net, 'escrow_release',
      'Sale payout for purchase ' || p.id::text || ' (net after 5% fee)');
    INSERT INTO public.balance_transactions (profile_id, admin_id, amount, previous_balance, new_balance, transaction_type, note)
    VALUES (sp.id, auth.uid(), -fee, sp.balance + net, sp.balance + net, 'sale_commission',
      '5% platform commission on sale ' || p.id::text);
  END IF;

  UPDATE public.purchases SET status = 'approved', confirmed_at = now(), updated_at = now() WHERE id = _purchase_id;
  PERFORM set_config('app.bypass_profile_guard', 'off', true);

  IF l.seller_id IS NOT NULL THEN
    INSERT INTO public.notifications (user_id, type, title, body, link)
    VALUES (l.seller_id, 'purchase_update', 'Payment released',
      'Buyer confirmed receipt. ₹' || net || ' credited (after 5% fee).', '/my-listings');
  END IF;
  RETURN jsonb_build_object('ok', true, 'gross', price, 'fee', fee, 'net', net);
END;
$function$;

DROP POLICY IF EXISTS "Sellers/admin can update auctions" ON public.auctions;
DROP POLICY IF EXISTS "Sellers can create own auctions" ON public.auctions;
REVOKE INSERT, UPDATE ON public.auctions FROM PUBLIC, anon, authenticated;

DROP POLICY IF EXISTS "Buyers create offers" ON public.offers;
DROP POLICY IF EXISTS "Parties update offers" ON public.offers;
REVOKE INSERT, UPDATE ON public.offers FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.respond_offer(_offer_id uuid, _action text, _counter numeric DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  o public.offers%ROWTYPE;
  l public.id_listings%ROWTYPE;
  buyer_profile public.profiles%ROWTYPE;
  new_purchase uuid;
BEGIN
  IF auth.uid() IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_authenticated'); END IF;
  SELECT * INTO o FROM public.offers WHERE id = _offer_id FOR UPDATE;
  IF o.id IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_found'); END IF;
  IF o.buyer_id = o.seller_id THEN RETURN jsonb_build_object('ok', false, 'reason', 'own_offer'); END IF;
  IF o.status <> 'pending' THEN RETURN jsonb_build_object('ok', false, 'reason', 'invalid_state'); END IF;
  IF o.expires_at < now() THEN
    UPDATE public.offers SET status = 'expired', updated_at = now() WHERE id = _offer_id;
    RETURN jsonb_build_object('ok', false, 'reason', 'expired');
  END IF;
  IF _action NOT IN ('accept', 'reject', 'counter', 'cancel') THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_action');
  END IF;

  IF _action = 'cancel' THEN
    IF o.buyer_id <> auth.uid() THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_buyer'); END IF;
    UPDATE public.offers SET status = 'cancelled', updated_at = now() WHERE id = _offer_id;
    RETURN jsonb_build_object('ok', true);
  END IF;

  IF o.seller_id <> auth.uid() THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_seller'); END IF;
  IF _action = 'reject' THEN
    UPDATE public.offers SET status = 'rejected', updated_at = now() WHERE id = _offer_id;
    INSERT INTO public.notifications (user_id, type, title, body, link)
    VALUES (o.buyer_id, 'offer', 'Offer rejected', 'Your offer was declined', '/my-purchases');
    RETURN jsonb_build_object('ok', true);
  END IF;

  IF _action = 'counter' THEN
    IF _counter IS NULL OR _counter <= 0 THEN RETURN jsonb_build_object('ok', false, 'reason', 'invalid_counter'); END IF;
    UPDATE public.offers SET status = 'countered', counter_amount = _counter, updated_at = now() WHERE id = _offer_id;
    INSERT INTO public.notifications (user_id, type, title, body, link)
    VALUES (o.buyer_id, 'offer', 'Seller counter offer', 'Counter: ₹' || _counter, '/my-purchases');
    RETURN jsonb_build_object('ok', true);
  END IF;

  SELECT * INTO l FROM public.id_listings WHERE id = o.listing_id;
  IF l.id IS NULL OR l.seller_id IS DISTINCT FROM o.seller_id THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'listing_seller_mismatch');
  END IF;
  IF l.seller_id = auth.uid() OR o.buyer_id = l.seller_id THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'own_listing');
  END IF;
  IF public.is_listing_sold(o.listing_id) THEN RETURN jsonb_build_object('ok', false, 'reason', 'sold'); END IF;

  SELECT * INTO buyer_profile FROM public.profiles WHERE user_id = o.buyer_id FOR UPDATE;
  IF buyer_profile.id IS NULL OR buyer_profile.balance < o.amount THEN
    UPDATE public.offers SET status = 'rejected', updated_at = now() WHERE id = _offer_id;
    RETURN jsonb_build_object('ok', false, 'reason', 'buyer_insufficient');
  END IF;

  PERFORM set_config('app.bypass_profile_guard', 'on', true);
  UPDATE public.profiles SET balance = balance - o.amount WHERE id = buyer_profile.id;
  PERFORM set_config('app.bypass_profile_guard', 'off', true);

  INSERT INTO public.balance_transactions (profile_id, admin_id, amount, previous_balance, new_balance, transaction_type, note)
  VALUES (buyer_profile.id, buyer_profile.user_id, -o.amount, buyer_profile.balance, buyer_profile.balance - o.amount,
    'escrow_hold', 'Offer accepted - escrow');
  INSERT INTO public.purchases (listing_id, buyer_id, status)
  VALUES (o.listing_id, o.buyer_id, 'pending_delivery') RETURNING id INTO new_purchase;
  UPDATE public.offers SET status = 'accepted', updated_at = now() WHERE id = _offer_id;
  RETURN jsonb_build_object('ok', true, 'purchase_id', new_purchase);
END;
$function$;

DROP POLICY IF EXISTS "Authenticated users can join" ON public.tournament_participants;
DROP POLICY IF EXISTS "Users can leave tournaments" ON public.tournament_participants;
REVOKE INSERT, DELETE ON public.tournament_participants FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.join_tournament(_tournament_id uuid, _ff_name text, _ff_uid text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  t public.tournaments%ROWTYPE;
  me public.profiles%ROWTYPE;
  joined_count integer;
  previous_balance numeric;
BEGIN
  IF auth.uid() IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_authenticated'); END IF;
  IF _ff_name IS NULL OR length(btrim(_ff_name)) < 1 OR length(btrim(_ff_name)) > 60
     OR _ff_uid IS NULL OR length(btrim(_ff_uid)) < 1 OR length(btrim(_ff_uid)) > 40 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_player_details');
  END IF;

  SELECT * INTO t FROM public.tournaments WHERE id = _tournament_id FOR UPDATE;
  IF t.id IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_found'); END IF;
  IF t.status <> 'upcoming' OR t.start_time <= now() THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_open');
  END IF;
  IF EXISTS (SELECT 1 FROM public.tournament_participants WHERE tournament_id = t.id AND user_id = auth.uid()) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'already_joined');
  END IF;

  SELECT count(*)::integer INTO joined_count
  FROM public.tournament_participants WHERE tournament_id = t.id;
  IF joined_count >= t.max_players THEN RETURN jsonb_build_object('ok', false, 'reason', 'full'); END IF;

  IF t.entry_fee > 0 THEN
    SELECT * INTO me FROM public.profiles WHERE user_id = auth.uid() FOR UPDATE;
    IF me.id IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'no_profile'); END IF;
    IF me.balance < t.entry_fee THEN RETURN jsonb_build_object('ok', false, 'reason', 'insufficient_balance'); END IF;
    previous_balance := me.balance;
    PERFORM set_config('app.bypass_profile_guard', 'on', true);
    UPDATE public.profiles SET balance = balance - t.entry_fee WHERE id = me.id;
    PERFORM set_config('app.bypass_profile_guard', 'off', true);
    INSERT INTO public.balance_transactions (profile_id, admin_id, amount, previous_balance, new_balance, transaction_type, note)
    VALUES (me.id, me.user_id, -t.entry_fee, previous_balance, previous_balance - t.entry_fee,
      'tournament_entry', 'Entry fee for tournament ' || t.id::text);
  END IF;

  INSERT INTO public.tournament_participants (tournament_id, user_id, ff_name, ff_uid)
  VALUES (t.id, auth.uid(), btrim(_ff_name), btrim(_ff_uid));
  RETURN jsonb_build_object('ok', true, 'entry_fee', t.entry_fee);
END;
$function$;

CREATE OR REPLACE FUNCTION public.leave_tournament(_tournament_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  t public.tournaments%ROWTYPE;
  me public.profiles%ROWTYPE;
  previous_balance numeric;
BEGIN
  IF auth.uid() IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_authenticated'); END IF;
  SELECT * INTO t FROM public.tournaments WHERE id = _tournament_id FOR UPDATE;
  IF t.id IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_found'); END IF;
  IF t.status <> 'upcoming' OR t.start_time <= now() THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_open');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.tournament_participants WHERE tournament_id = t.id AND user_id = auth.uid()) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_joined');
  END IF;

  DELETE FROM public.tournament_participants WHERE tournament_id = t.id AND user_id = auth.uid();
  IF t.entry_fee > 0 THEN
    SELECT * INTO me FROM public.profiles WHERE user_id = auth.uid() FOR UPDATE;
    IF me.id IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'no_profile'); END IF;
    previous_balance := me.balance;
    PERFORM set_config('app.bypass_profile_guard', 'on', true);
    UPDATE public.profiles SET balance = balance + t.entry_fee WHERE id = me.id;
    PERFORM set_config('app.bypass_profile_guard', 'off', true);
    INSERT INTO public.balance_transactions (profile_id, admin_id, amount, previous_balance, new_balance, transaction_type, note)
    VALUES (me.id, me.user_id, t.entry_fee, previous_balance, previous_balance + t.entry_fee,
      'tournament_refund', 'Entry fee refunded for tournament ' || t.id::text);
  END IF;

  RETURN jsonb_build_object('ok', true, 'refunded', t.entry_fee > 0, 'amount', t.entry_fee);
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.join_tournament(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.join_tournament(uuid, text, text) TO authenticated;
REVOKE EXECUTE ON FUNCTION public.leave_tournament(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.leave_tournament(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.get_seller_public_profile(_user_id uuid)
RETURNS TABLE(user_id uuid, display_name text, email text, avatar_url text, is_verified_seller boolean, created_at timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
  SELECT p.user_id, p.display_name,
    CASE WHEN auth.uid() = p.user_id OR public.has_role(auth.uid(), 'admin'::app_role) THEN p.email ELSE NULL END,
    p.avatar_url, p.is_verified_seller, p.created_at
  FROM public.profiles p
  WHERE p.user_id = _user_id;
$function$;

REVOKE SELECT ON public.tournaments FROM PUBLIC, anon, authenticated;
GRANT SELECT (id, title, description, game_name, game_mode, max_players, entry_fee, prize_pool,
  start_time, status, image_url, created_by, created_at, updated_at, winner_id)
ON public.tournaments TO authenticated;
DROP POLICY IF EXISTS "Anyone can view tournaments" ON public.tournaments;
CREATE POLICY "Signed-in users can view tournament records"
ON public.tournaments FOR SELECT TO authenticated
USING (auth.uid() IS NOT NULL);

CREATE OR REPLACE VIEW public.tournament_public_catalog WITH (security_barrier = true) AS
SELECT id, title, description, game_name, game_mode, max_players, entry_fee, prize_pool,
  start_time, status, image_url, created_by, created_at, updated_at, winner_id
FROM public.tournaments;
GRANT SELECT ON public.tournament_public_catalog TO anon, authenticated;

REVOKE EXECUTE ON FUNCTION public.get_tournament_credentials(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_tournament_credentials(uuid) TO authenticated;

DROP POLICY IF EXISTS "Clients can read published app builds" ON storage.objects;
DROP POLICY IF EXISTS "Admins can read app builds" ON storage.objects;
CREATE POLICY "Admins can read app builds"
ON storage.objects FOR SELECT TO authenticated
USING (bucket_id = 'app-builds' AND public.has_role(auth.uid(), 'admin'::app_role));