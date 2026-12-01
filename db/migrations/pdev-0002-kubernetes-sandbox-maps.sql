CREATE TABLE IF NOT EXISTS public.kubernetes_sandbox_activity (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT kubernetes_sandbox_activity_pkey PRIMARY KEY (tenant_id, id),
    CONSTRAINT kubernetes_sandbox_activity_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id)
);

ALTER TABLE public.kubernetes_sandbox_activity ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.kubernetes_sandbox_activity;
CREATE POLICY tenant_isolation ON public.kubernetes_sandbox_activity USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE OR REPLACE FUNCTION public.claim_kubernetes_sandbox_activity() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM kubernetes_sandbox_activity WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE OR REPLACE FUNCTION public.claim_kubernetes_sandbox_activity_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'kubernetes_sandbox_activity'::text FROM kubernetes_sandbox_activity WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

CREATE TABLE IF NOT EXISTS public.kubernetes_config_epochs (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT kubernetes_config_epochs_pkey PRIMARY KEY (tenant_id, id),
    CONSTRAINT kubernetes_config_epochs_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id)
);

ALTER TABLE public.kubernetes_config_epochs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.kubernetes_config_epochs;
CREATE POLICY tenant_isolation ON public.kubernetes_config_epochs USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE OR REPLACE FUNCTION public.claim_kubernetes_config_epochs() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM kubernetes_config_epochs WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE OR REPLACE FUNCTION public.claim_kubernetes_config_epochs_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'kubernetes_config_epochs'::text FROM kubernetes_config_epochs WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;
