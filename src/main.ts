import 'dotenv/config'
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { ValidationPipe } from '@nestjs/common';
import { allowedCorsOrigins, swaggerEnabled } from './config/hosting';

async function bootstrap() {

  const app = await NestFactory.create(AppModule);

  app.setGlobalPrefix('api');

  // DEPLOY-02 — CORS: the WEB_URL origin (+ local origins outside hosted environments).
  app.enableCors({ origin: allowedCorsOrigins() });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    })
  );

  // DEPLOY-02 — Swagger documents the whole API: disabled on every hosted environment.
  const docs = swaggerEnabled();
  if (docs) {
    const config = new DocumentBuilder()
      .setTitle('VELARIUM API')
      .setDescription('The VELARIUM API description')
      .setVersion('1.0')
      .addTag('VELARIUM')
      .addBearerAuth({
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      })
      .build();

    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api/docs', app, document);
  }

  const port = Number(process.env.PORT) || 2026
  await app.listen(port, "0.0.0.0")

  console.log(`✅ API démarrée sur http://127.0.0.1:${port}`)
  if (docs) console.log(`📘 Swagger disponible sur http://127.0.0.1:${port}/api/docs`)
}
bootstrap();
