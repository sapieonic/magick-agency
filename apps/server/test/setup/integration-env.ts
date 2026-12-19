import { TEST_DB_URL } from '../../../../packages/db/test/helpers/test-db.js';
import { TEST_REDIS_URL } from '../helpers/test-redis.js';

process.env['NODE_ENV'] = 'test';
process.env['DATABASE_URL'] = TEST_DB_URL;
process.env['REDIS_URL'] = TEST_REDIS_URL;

// The platform's dialling defaults (docs/security.md SEC12, SEC14) are 8 AM–7 PM and India only.
// Suites written before them dial +1 and +44 numbers at whatever hour the run happens to be, so the
// test process opens both: any hour, any country (the built-in block still applies). A test of the
// ceiling or the allow-list sets a tenant's own policy (`tenant_dialling_policy`), or the reader.
process.env['DIALLING_DEFAULT_CEILING'] ??= '00:00-24:00';
process.env['DIALLING_DEFAULT_CALLING_CODES'] ??= '*';
