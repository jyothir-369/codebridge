import express from 'express';
import { authRouter } from './auth.js';
import { userRouter } from './users.js';

const app = express();
app.use(express.json());

// TODO: add rate limiting
app.use('/auth', authRouter);
app.use('/users', userRouter);

const PORT = process.env['PORT'] || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
