/** Minimal ambient declarations for local TypeScript checks of Supabase Edge Functions. */
declare const Deno: {
  env: { get(name: string): string | undefined };
  serve(handler: (request: Request) => Response | Promise<Response>): void;
};
declare module "https://esm.sh/@supabase/supabase-js@2.49.1" {
  export function createClient(...args: any[]): any;
}
