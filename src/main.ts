// Must load first so Sentry can instrument the modules imported below.
import './instrument';

import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import * as Sentry from '@sentry/nestjs';
import { AppModule } from './app.module';
import { ApiConfigService } from './config/api-config.service';
import { SentryLogger } from './lib/sentry-logger';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    rawBody: true,
    logger: new SentryLogger(),
  });

  // Configure CORS using allowed origins from config
  const config = app.get(ApiConfigService);
  const allowedOrigins = config.get('CORS_ALLOWED_ORIGINS');

  app.enableCors({
    origin: (origin, callback) => {
      // Allow requests with no origin (mobile apps, curl, etc.)
      if (!origin) {
        callback(null, true);
        return;
      }

      // If no origins configured, allow all (development mode)
      if (allowedOrigins.length === 0 || allowedOrigins[0] === '') {
        callback(null, true);
        return;
      }

      // Check if origin is in allowed list
      if (allowedOrigins.includes(origin)) {
        callback(null, true);
      } else {
        callback(new Error('Not allowed by CORS'));
      }
    },
    credentials: true,
  });

  await app.listen(process.env.PORT ?? 3000);
}

/**
 * Ends the process with exit code 1 when startup fails, so the host sees a
 * crash and restarts it. Sentry's unhandled-rejection handler only reports
 * the error; without this the process would end with code 0, as if it had
 * finished normally.
 */
bootstrap().catch(async (error: unknown) => {
  new Logger('Bootstrap').fatal('Startup failed', error);
  // `process.exit` drops queued reports, so give this one time to send.
  await Sentry.flush(2000);
  process.exit(1);
});
