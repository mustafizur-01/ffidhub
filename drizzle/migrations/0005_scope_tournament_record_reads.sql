DROP POLICY "Signed-in users can view tournament records" ON public.tournaments;
CREATE POLICY "Creators and admins can view tournament records"
ON public.tournaments
FOR SELECT
TO authenticated
USING (
  auth.uid() = created_by
  OR public.has_role(auth.uid(), 'admin'::public.app_role)
);