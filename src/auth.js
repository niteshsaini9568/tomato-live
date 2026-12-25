import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { pool } from './db.js';
import { AppError } from './errors.js';

export const signToken = (user) =>
  jwt.sign({ sub: user.id, role: user.role }, config.jwtSecret, { expiresIn: '7d' });

// preHandler: verifies the JWT (header, or ?token= for EventSource) and checks the role.
export function auth(...roles) {
  return async (req) => {
    const header = req.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7) : req.query?.token;
    if (!token) throw new AppError(401, 'UNAUTHORIZED', 'Missing bearer token');
    let payload;
    try {
      payload = jwt.verify(token, config.jwtSecret);
    } catch {
      throw new AppError(401, 'UNAUTHORIZED', 'Invalid or expired token');
    }
    req.user = { id: payload.sub, role: payload.role };
    if (roles.length && !roles.includes(payload.role)) {
      throw new AppError(403, 'FORBIDDEN', `Requires role: ${roles.join(' or ')}`);
    }
  };
}

export function assertSelf(req, id) {
  if (req.user.role !== 'admin' && req.user.id !== id) {
    throw new AppError(403, 'FORBIDDEN', 'You can only act as yourself');
  }
}

const hashPassword = (pw) => {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(pw, salt, 32).toString('hex')}`;
};
const checkPassword = (pw, stored) => {
  const [salt, hash] = (stored || ':').split(':');
  const actual = scryptSync(pw, salt, 32);
  const expected = Buffer.from(hash, 'hex');
  return expected.length === actual.length && timingSafeEqual(actual, expected);
};

export async function seedAdmin() {
  await pool.query(
    `INSERT INTO users (role, name, email, password_hash) VALUES ('admin', 'Admin', $1, $2)
     ON CONFLICT (email) DO NOTHING`,
    [config.adminEmail, hashPassword(config.adminPassword)],
  );
}

const point = {
  lat: { type: 'number', minimum: -90, maximum: 90 },
  lng: { type: 'number', minimum: -180, maximum: 180 },
};

export async function authRoutes(app) {
  app.post('/api/auth/register', {
    schema: {
      tags: ['auth'],
      summary: 'Sign up as a customer, restaurant or rider',
      body: {
        type: 'object',
        required: ['role', 'name', 'email', 'password'],
        additionalProperties: false,
        properties: {
          role: { enum: ['customer', 'restaurant', 'rider'] },
          name: { type: 'string', minLength: 1, maxLength: 100 },
          email: { type: 'string', format: 'email', maxLength: 200 },
          password: { type: 'string', minLength: 8, maxLength: 200 },
          ...point,
          capacity: { type: 'integer', minimum: 1, maximum: 5 },
        },
      },
    },
  }, async (req, reply) => {
    const { role, name, email, password, lat = null, lng = null, capacity } = req.body;
    if (role === 'restaurant' && (lat === null || lng === null)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Restaurants need lat and lng');
    }
    const { rows } = await pool.query(
      `INSERT INTO users (role, name, email, password_hash, lat, lng, capacity)
       VALUES ($1, $2, lower($3), $4, $5, $6, $7) ON CONFLICT (email) DO NOTHING RETURNING id, role, name`,
      [role, name, email, hashPassword(password), lat, lng, role === 'rider' ? capacity ?? 2 : 0],
    );
    if (!rows[0]) throw new AppError(409, 'EMAIL_TAKEN', 'Email already registered');
    reply.code(201).send({ user: rows[0], token: signToken(rows[0]) });
  });

  app.post('/api/auth/login', {
    schema: {
      tags: ['auth'],
      summary: 'Exchange email and password for a JWT',
      body: {
        type: 'object',
        required: ['email', 'password'],
        properties: { email: { type: 'string' }, password: { type: 'string' } },
      },
    },
  }, async (req) => {
    const { rows } = await pool.query('SELECT id, role, name, password_hash FROM users WHERE email = lower($1)', [req.body.email]);
    if (!rows[0] || !checkPassword(req.body.password, rows[0].password_hash)) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Wrong email or password');
    }
    const { id, role, name } = rows[0];
    return { user: { id, role, name }, token: signToken(rows[0]) };
  });
}
