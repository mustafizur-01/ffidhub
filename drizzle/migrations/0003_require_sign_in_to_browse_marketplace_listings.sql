REVOKE SELECT (id, id_level, login_method, key_items, price, image_url, is_email_binded, created_at, updated_at, seller_id) ON public.id_listings FROM anon;

DROP POLICY IF EXISTS "Anyone can view basic listing info" ON public.id_listings;

CREATE POLICY "Signed-in users can view listings"
ON public.id_listings
FOR SELECT
TO authenticated
USING (auth.uid() IS NOT NULL);