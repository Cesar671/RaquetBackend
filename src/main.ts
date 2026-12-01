import { NestFactory } from '@nestjs/core';
import { json, urlencoded } from 'express'
import { AppModule, ObserveInstrument } from './app.module.js';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    instrument: ObserveInstrument,
    bodyParser: false,
  });
  app.use('/api/admin/data/preview', json({ limit: '25mb' }))
  app.use('/api/admin/data/import', json({ limit: '25mb' }))
  app.use(json({ limit: '1mb' }))
  app.use(urlencoded({ extended: true, limit: '1mb' }))
  const allowedOrigins = (process.env.ALLOWED_ORIGINS
    || 'http://localhost:5173,http://localhost:5174')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)
  app.enableCors({ origin: allowedOrigins, credentials: true })
  await app.listen(process.env.PORT ?? 3000);
}
await bootstrap();
