import type { StepUpIntent } from "@nsgfw/db";
import type { FastifyReply, FastifyRequest } from "fastify";

export type PrepareStepUp = (
  reply: FastifyReply,
  sessionHash: string,
  intent: StepUpIntent,
) => Promise<{ location: string; state: string }>;

export async function replyToCriticalChange(
  request: FastifyRequest,
  reply: FastifyReply,
  sessionHash: string,
  prepare: PrepareStepUp,
  result: { status: 204 | 403 | 409 } | { status: 428; intent: StepUpIntent },
) {
  if (result.status === 428 && request.headers.prefer === "interactive") {
    try {
      const challenge = await prepare(reply, sessionHash, result.intent);
      return await reply.code(428).send(challenge);
    } catch {
      return reply.code(503).send();
    }
  }
  return reply.code(result.status).send();
}
