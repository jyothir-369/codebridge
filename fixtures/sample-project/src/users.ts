import { Router } from 'express';
import { query } from './db.js';
import { requireAuth } from './auth.js';

export const userRouter = Router();

userRouter.get('/', requireAuth, async (req, res) => {
  // FIXME: N+1 query potential here
  const users = await query('SELECT * FROM users');
  res.json(users);
});

userRouter.get('/:id', requireAuth, async (req, res) => {
  const { id } = req.params;
  const user = await query('SELECT * FROM users WHERE id = $1', [id]);
  res.json(user);
});
