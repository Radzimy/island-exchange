import type { FastifyInstance } from "fastify";

interface VerifyNinBody {
  nin?: unknown;
}

interface DriverStatusBody {
  license_number?: unknown;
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

  app.post<{ Body: DriverStatusBody }>("/mock/dmv/driver-status", async (req, reply) => {
    const licenseNumber = req.body?.license_number;
    if (typeof licenseNumber !== "string" || licenseNumber.trim() === "") {
      reply.code(400);
      return { error: "license_number (string) is required" };
    }

    return {
      license_number: licenseNumber,
      valid: true,
      status: "valid",
      license_class: "B",
      issued_on: "2021-03-15",
      expires_on: "2031-03-14",
      endorsements: [],
      suspensions: [],
      checked_at: new Date().toISOString(),
    };
  });
}
