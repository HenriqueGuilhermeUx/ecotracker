import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";

const DEV_SECRET = "development-secret";
const configuredSecret = process.env.JWT_SECRET?.trim();

if (!configuredSecret && process.env.NODE_ENV === "production") {
  // Sem segredo, qualquer pessoa que conheça o valor padrão poderia forjar um token de admin.
  throw new Error("JWT_SECRET é obrigatório em produção.");
}
if (configuredSecret && configuredSecret.length < 32 && process.env.NODE_ENV === "production") {
  throw new Error("JWT_SECRET deve ter pelo menos 32 caracteres em produção.");
}

const secret = configuredSecret || DEV_SECRET;

export function createAdminToken(): string {
  return jwt.sign({ role: "admin" }, secret, { expiresIn: "12h", algorithm: "HS256" });
}

export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  const token = header?.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) {
    res.status(401).json({ error: "Não autenticado" });
    return;
  }
  try {
    const payload = jwt.verify(token, secret, { algorithms: ["HS256"] }) as { role?: string };
    if (payload.role !== "admin") throw new Error("forbidden");
    next();
  } catch {
    res.status(403).json({ error: "Sessão inválida ou expirada" });
  }
}
