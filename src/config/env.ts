import 'dotenv/config';

export const env = {
  port: Number(process.env.PORT || 4000),
  nodeEnv: process.env.NODE_ENV || 'development',
  databaseUrl: process.env.DATABASE_URL || '',
  jwtSecret: process.env.JWT_SECRET || 'change_me',
  geniusPayApiUrl: process.env.GENIUSPAY_API_URL || 'https://geniuspay.ci/api/v1/merchant',
  geniusPayApiKey: process.env.GENIUSPAY_API_KEY || '',
  geniusPayWebhookSecret: process.env.GENIUSPAY_WEBHOOK_SECRET || '',
  resendApiKey: process.env.RESEND_API_KEY || '',
  emailFrom: process.env.EMAIL_FROM || 'BOLOU-HK <onboarding@resend.dev>',
};