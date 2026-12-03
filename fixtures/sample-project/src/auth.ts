import { Router } from 'express';

export const authRouter = Router();

// TODO: implement proper JWT verification
export function requireAuth(req: any, res: any, next: any) {
  const token = req.headers.authorization;
  if (!token) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

authRouter.post('/login', (req, res) => {
  res.json({ token: 'mock-jwt-token' });
});

authRouter.post('/refresh', (req, res) => {
  res.json({ token: 'mock-refreshed-token' });
});
