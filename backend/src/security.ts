import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";

/**
 * Compara dois segredos em tempo constante.
 * Evita que diferenças de tempo de resposta revelem quantos caracteres batem.
 */
export function safeEqual(received: unknown, expected: string | undefined | null): boolean {
  if (typeof received !== "string" || !expected) return false;
  const a = crypto.createHash("sha256").update(received, "utf8").digest();
  const b = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(a, b);
}

type Bucket = { count: number; resetAt: number };

/**
 * Limitador de requisições em memória, por chave (IP ou chave de API).
 * Suficiente para uma única instância; com várias instâncias, trocar por Redis.
 */
export function createRateLimiter(options: { windowMs: number; max: number; name: string }) {
  const buckets = new Map<string, Bucket>();
  let lastSweep = Date.now();

  function hit(key: string): { allowed: boolean; retryAfterSeconds: number } {
    const now = Date.now();
    if (now - lastSweep > options.windowMs) {
      for (const [k, bucket] of buckets) if (bucket.resetAt <= now) buckets.delete(k);
      lastSweep = now;
    }
    const bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + options.windowMs });
      return { allowed: true, retryAfterSeconds: 0 };
    }
    bucket.count += 1;
    if (bucket.count > options.max) {
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  function reset(key: string) {
    buckets.delete(key);
  }

  function middleware(keyOf: (req: Request) => string = clientKey) {
    return (req: Request, res: Response, next: NextFunction) => {
      const result = hit(`${options.name}:${keyOf(req)}`);
      if (!result.allowed) {
        res.setHeader("Retry-After", String(result.retryAfterSeconds));
        res.status(429).json({ error: "Muitas solicitações em pouco tempo. Aguarde e tente novamente.", code: "RATE_LIMITED" });
        return;
      }
      next();
    };
  }

  return { hit, reset, middleware };
}

/**
 * IP de quem conectou na API, segundo o proxy do Render (exige app.set("trust proxy", 1)).
 * Não usa o primeiro item de X-Forwarded-For, que o cliente pode forjar.
 */
export function clientIp(req: Request): string {
  return (req.ip || req.socket.remoteAddress || "unknown").trim();
}

/**
 * Chave para formulários públicos: o tráfego que passa pelo proxy da Netlify chega ao Render
 * com o IP da Netlify, então usamos também o cabeçalho de IP do cliente que a Netlify envia.
 * Quem chamar o Render direto pode forjar esse cabeçalho; aqui isso só cria novos contadores,
 * por isso este limitador serve para conter abuso comum, não um atacante determinado.
 */
export function clientKey(req: Request): string {
  const netlify = req.headers["x-nf-client-connection-ip"];
  const viaNetlify = Array.isArray(netlify) ? netlify[0] : netlify;
  return viaNetlify ? `${clientIp(req)}|${viaNetlify.trim()}` : clientIp(req);
}

/** Tolerância de centavos ao comparar valor pago com valor devido. */
export const PAYMENT_TOLERANCE_BRL = 0.01;

export function isUnderpaid(paidBrl: number | undefined | null, dueBrl: number): boolean {
  if (paidBrl == null || !Number.isFinite(paidBrl)) return false;
  return paidBrl + PAYMENT_TOLERANCE_BRL < dueBrl;
}
