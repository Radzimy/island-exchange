import type { FastifyInstance } from "fastify";
import type { AgencyPools } from "../agencyPools.js";
import { cardPhoto } from "../services/nid.js";

/** The photo on an NID card, for the NID's own page or for an agency checking who someone is. */
export function photoRoute(
  app: FastifyInstance,
  pools: AgencyPools,
  apiBase: string,
  viewer: Parameters<typeof cardPhoto>[2],
): void {
  app.get<{ Params: { cardNo: string } }>(`${apiBase}/cards/:cardNo/photo`, async (req, reply) => {
    const jpeg = await cardPhoto(pools, req.params.cardNo, viewer);
    reply.type("image/jpeg").header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff");
    return reply.send(jpeg);
  });
}
