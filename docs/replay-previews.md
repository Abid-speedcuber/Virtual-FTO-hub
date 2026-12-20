# Replay previews

The Cloudflare Worker serves Open Graph metadata for the simulator's existing 3×3 temporary links. It reads the same public Supabase RPC as the replay viewer, so the same expiry applies. The preview uses the solver name stored in the recording when available and shows the original scramble from the centered CIF view, with the four rear faces projected around it. Opening the page takes the browser to the replay.

Deploy from the simulator directory with Wrangler after authenticating to Cloudflare. Pass the project's existing browser key (anon or publishable) as `SUPABASE_PUBLIC_KEY`, for example with `wrangler deploy --var "SUPABASE_PUBLIC_KEY:$public_key"`. The project URL is in `wrangler.jsonc`. No privileged Supabase key is needed.

The simulator defaults to `https://solve-replay.ftoers-fto-simulator.workers.dev`. Set `VITE_REPLAY_PREVIEW_ORIGIN` to override it for local development or set it to an empty value to generate the original temporary links. Direct simulator links using `#short=` or a full recording payload continue to work.
