
-- 6. Explicit table & schema grants (required on newer Supabase Postgres projects)
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT SELECT ON TABLE public.cases TO anon;
GRANT ALL ON TABLE public.cases TO authenticated, service_role;
GRANT ALL ON TABLE public.practice_profiles TO authenticated, service_role;
GRANT ALL ON TABLE public.doctors TO authenticated, service_role;
GRANT ALL ON TABLE public.clinics TO authenticated, service_role;
