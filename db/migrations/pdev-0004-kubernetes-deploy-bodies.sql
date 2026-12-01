CREATE TABLE IF NOT EXISTS public.kubernetes_deploy_bodies (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT kubernetes_deploy_bodies_pkey PRIMARY KEY (tenant_id, id),
    CONSTRAINT kubernetes_deploy_bodies_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id)
);

ALTER TABLE public.kubernetes_deploy_bodies ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.kubernetes_deploy_bodies;
CREATE POLICY tenant_isolation ON public.kubernetes_deploy_bodies USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE OR REPLACE FUNCTION public.claim_kubernetes_deploy_bodies() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM kubernetes_deploy_bodies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE OR REPLACE FUNCTION public.claim_kubernetes_deploy_bodies_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'kubernetes_deploy_bodies'::text FROM kubernetes_deploy_bodies WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;
