import { createClient } from 'npm:@supabase/supabase-js@2';
import { corsHeaders } from 'npm:@supabase/supabase-js@2/cors';
import { z } from 'npm:zod@3';

const requestSchema = z.object({
  release_id: z.string().uuid(),
}).strict();

const jsonHeaders = { ...corsHeaders, 'Content-Type': 'application/json' };

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'method_not_allowed' }), {
      status: 405,
      headers: jsonHeaders,
    });
  }

  try {
    const parsed = requestSchema.safeParse(await req.json());
    if (!parsed.success) {
      return new Response(JSON.stringify({ error: 'invalid_release' }), {
        status: 400,
        headers: jsonHeaders,
      });
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !serviceRoleKey) {
      return new Response(JSON.stringify({ error: 'download_unavailable' }), {
        status: 503,
        headers: jsonHeaders,
      });
    }

    const adminClient = createClient(supabaseUrl, serviceRoleKey);
    const { data: release } = await adminClient
      .from('app_releases')
      .select('apk_path')
      .eq('id', parsed.data.release_id)
      .eq('is_published', true)
      .maybeSingle();

    if (!release?.apk_path) {
      return new Response(JSON.stringify({ error: 'release_unavailable' }), {
        status: 404,
        headers: jsonHeaders,
      });
    }

    const { data, error } = await adminClient.storage
      .from('app-builds')
      .createSignedUrl(release.apk_path, 10 * 60, { download: true });

    if (error || !data?.signedUrl) {
      return new Response(JSON.stringify({ error: 'download_unavailable' }), {
        status: 404,
        headers: jsonHeaders,
      });
    }

    return new Response(JSON.stringify({ signedUrl: data.signedUrl }), {
      status: 200,
      headers: jsonHeaders,
    });
  } catch {
    return new Response(JSON.stringify({ error: 'download_unavailable' }), {
      status: 400,
      headers: jsonHeaders,
    });
  }
});