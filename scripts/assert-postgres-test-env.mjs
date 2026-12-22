const value = process.env.POSTGRES_TEST_DATABASE_URL;
if (!value) {
  console.error("Set POSTGRES_TEST_DATABASE_URL to a dedicated local test database.");
  process.exit(1);
}

try {
  const url = new URL(value);
  const database = decodeURIComponent(url.pathname.slice(1));
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !["127.0.0.1", "localhost", "::1"].includes(url.hostname) ||
    database !== "dellivery_ndr_test"
  ) {
    throw new Error();
  }
} catch {
  console.error(
    "PostgreSQL tests only accept loopback URLs for the dedicated dellivery_ndr_test database."
  );
  process.exit(1);
}
