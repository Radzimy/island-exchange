import type { FastifyInstance } from "fastify";

interface VerifyNinBody {
  nin?: unknown;
}

export async function mockRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Body: VerifyNinBody }>("/mock/civil-registry/verify-nin", async (req, reply) => {
    const nin = req.body?.nin;
    if (typeof nin !== "string" || nin.trim() === "") {
      reply.code(400);
      return { error: "nin (string) is required" };
    }

    return {
      verified: true,
      nin,
      status: "active",
      checked_at: new Date().toISOString(),
    };
  });
}
