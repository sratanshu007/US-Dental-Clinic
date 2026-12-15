// Loaded first by tests so config picks these up before dotenv/config runs.
process.env.NODE_ENV = "test";
process.env.PUBLIC_API_URL = "http://localhost:4000";
process.env.CORS_ORIGINS = "http://localhost:3000";
process.env.ALLOW_UNSIGNED_WEBHOOKS = "true";
process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || "test-internal-api-key-0123456789abcdef";
process.env.OPEN_DENTAL_API_URL = "http://127.0.0.1:47811/api/v1";
process.env.OPEN_DENTAL_DEVELOPER_KEY = "devkey123";
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || "sk_test_dummy";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_secret";
process.env.PMS_SYNC_INLINE = "false";
process.env.JOBS_ENABLED = "false";
