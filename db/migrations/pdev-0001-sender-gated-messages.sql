SET LOCAL lock_timeout = '3s';
ALTER TABLE public.channel_messages ADD COLUMN IF NOT EXISTS sender_gated BOOLEAN NOT NULL DEFAULT FALSE;
