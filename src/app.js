import express from 'express';
import cors from 'cors';
import routes from './routes/index.js';

const app = express();

const corsOptions = {
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-admin-key', 'x-auth-token'],
  maxAge: 86400,
};

app.use(cors(corsOptions));
app.use(express.json());
app.use('/', routes);

export default app;