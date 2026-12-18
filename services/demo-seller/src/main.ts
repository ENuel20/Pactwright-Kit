/** Runs the demo seller as a long-lived server: `PORT=4100 pnpm --filter @pactwright-kit/demo-seller start`. */
import { serve } from "@hono/node-server";
import { createDemoSeller } from "./app.ts";

const port = Number(process.env.PORT ?? 4100);
serve({ fetch: createDemoSeller().fetch, port }, () => {
  console.log(`demo seller on http://localhost:${port}`);
});
