import express from 'express'
import cors from 'cors'
import multer from 'multer'
import 'dotenv/config'
import { randomBytes } from 'node:crypto';
import { MongoClient, ObjectId } from 'mongodb';
import { jwtVerify } from 'jose';

const app = express();
app.use(cors());
app.use(express.json());
// SSLCommerz posts its browser callbacks and IPN notifications as form-urlencoded
app.use(express.urlencoded({ extended: false }));

const port = process.env.PORT || 5000;
const CLIENT_URL = (process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/+$/, '');

// Storefront pricing rules (keep these in sync with the customer checkout page)
const DELIVERY_FEE = 2.99;
const FREE_DELIVERY_THRESHOLD = 35;
const PAYMENT_METHODS = ['SSLCommerz', 'Cash on Delivery'];

// Session-token settings shared with the Next.js frontend (green-basket).
// The frontend signs short-lived HS256 JWTs after Better Auth verifies the
// session; every protected API route verifies that token here.
const JWT_ISSUER = 'green-basket';
const JWT_AUDIENCE = 'green-basket-api';
const JWT_ALGORITHM = 'HS256';
const JWT_SECRET = String(process.env.JWT_SECRET || '').trim();
const JWT_SECRET_KEY = JWT_SECRET
  ? new TextEncoder().encode(JWT_SECRET)
  : null;

const OBJECT_ID_PATTERN = /^[a-f\d]{24}$/i;
const PHONE_PATTERN = /^[+\d][\d\s\-()]{6,19}$/;
const IMAGE_URL_PATTERN = /^https?:\/\/\S+$/i;

// Store manager / admin dashboard rules
const LOW_STOCK_THRESHOLD = 5;
const DEFAULT_STORE = Object.freeze({
  storeId: 'store_valley_organics',
  storeName: 'Valley Organics',
});
// Initial approved categories seeded into MongoDB on startup. After seeding,
// the categories collection is the single source of truth: managers request
// new categories and an admin approves or rejects them.
const DEFAULT_CATEGORY_NAMES = [
  'Fruits',
  'Vegetables',
  'Dairy & Eggs',
  'Bakery',
  'Pantry',
  'Beverages',
  'Meat & Seafood',
  'Snacks',
];
const CATEGORY_NAME_MAX_LENGTH = 40;
const CATEGORY_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9 &'.-]{1,39}$/;
const CATEGORY_REJECTION_REASON_MAX = 200;
// Store change requests: a store manager asks an admin to add, update or delete
// their store. Nothing changes until an admin accepts the request.
const STORE_REQUEST_TYPES = ['add', 'update', 'delete'];
const STORE_REQUEST_STATUSES = ['pending', 'reviewing', 'accepted', 'rejected'];
const STORE_REQUEST_OPEN_STATUSES = ['pending', 'reviewing'];
const STORE_REQUEST_REASON_MAX = 200;
// Dashboard notifications shown in the bell (admin requests + manager outcomes)
const NOTIFICATION_LIST_LIMIT = 30;
// Statuses a store manager can pick in Manage Orders (same order as the design)
const ACTIVE_ORDER_STATUSES = [
  'Pending',
  'Confirmed',
  'Processing',
  'Ready for Delivery',
  'Out for Delivery',
];
const FINAL_ORDER_STATUSES = ['Delivered', 'Cancelled'];
const MANAGER_ORDER_STATUSES = [
  ...ACTIVE_ORDER_STATUSES,
  ...FINAL_ORDER_STATUSES,
];
// Fulfilment moves a store manager may make: an active order can move to any
// other active step, or be completed / cancelled. Delivered and Cancelled are final.
const MANAGER_STATUS_TRANSITIONS = Object.fromEntries(
  MANAGER_ORDER_STATUSES.map((status) => [
    status,
    FINAL_ORDER_STATUSES.includes(status)
      ? []
      : MANAGER_ORDER_STATUSES.filter((option) => option !== status),
  ])
);
const WEEKDAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const MONTH_LABELS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];
const COUPON_CODE_PATTERN = /^[A-Z0-9][A-Z0-9_-]{2,19}$/;
const COUPON_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_COUPON_USAGE_LIMIT = 1000000;
const INACTIVE_ACCOUNT_MESSAGE =
  'This account has been deactivated. Please contact an administrator.';
const MAX_CART_QUANTITY = 99;

// Image uploads are stored on imgbb (the API key stays here on the server)
const IMGBB_UPLOAD_URL = 'https://api.imgbb.com/1/upload';
const MAX_IMAGE_MB = 5;
const MAX_IMAGE_BYTES = MAX_IMAGE_MB * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const UPLOAD_PURPOSES = ['profile', 'product', 'general'];

// SSLCommerz hosted checkout. The store credentials stay only in the backend
// .env file; SSLCOMMERZ_STORE_IS_LIVE=true switches from sandbox to live.
const SSLCOMMERZ_STORE_ID = String(process.env.SSLCOMMERZ_STORE_ID || '').trim();
const SSLCOMMERZ_STORE_PASS = String(process.env.SSLCOMMERZ_STORE_PASS || '').trim();
const SSLCOMMERZ_IS_LIVE = ['true', '1', 'yes'].includes(
  String(process.env.SSLCOMMERZ_STORE_IS_LIVE || '').trim().toLowerCase()
);
const SSLCOMMERZ_CONFIGURED = Boolean(SSLCOMMERZ_STORE_ID && SSLCOMMERZ_STORE_PASS);
const SSLCOMMERZ_BASE_URL = `https://${SSLCOMMERZ_IS_LIVE ? 'securepay' : 'sandbox'}.sslcommerz.com`;
const SSLCOMMERZ_INIT_URL = `${SSLCOMMERZ_BASE_URL}/gwprocess/v4/api.php`;
const SSLCOMMERZ_VALIDATE_URL = `${SSLCOMMERZ_BASE_URL}/validator/api/validationserverAPI.php`;
const SSLCOMMERZ_QUERY_URL = `${SSLCOMMERZ_BASE_URL}/validator/api/merchantTransIDvalidationAPI.php`;
const SSLCOMMERZ_TIMEOUT_MS = 20000;
const SSLCOMMERZ_CURRENCY = 'USD';

const client = new MongoClient(process.env.MONGODB_URL);

export async function connectToMongoDB() {
  try {
    await client.connect();
    console.log("You successfully connected to MongoDB!");
    return client;
  } catch (err) {
    console.dir(err);
  }
}

const mongoClient = await connectToMongoDB();
const db = client.db('greenbasket-database');
const productCollection = db.collection('products');
const userCollection = db.collection('user');
const sessionCollection = db.collection('session');
const ordersCollection = db.collection('orders');
const couponsCollection = db.collection('coupons');
const transactionsCollection = db.collection('transactions');
const countersCollection = db.collection('counters');
const storesCollection = db.collection('stores');
const cartsCollection = db.collection('carts');
const wishlistsCollection = db.collection('wishlists');
const stockMovementsCollection = db.collection('stockMovements');
const categoriesCollection = db.collection('categories');
const storeRequestsCollection = db.collection('storeRequests');
const notificationsCollection = db.collection('notifications');

/* ---------- Shared helpers ---------- */

const roundMoney = (value) => Math.round((Number(value) || 0) * 100) / 100;

const formatMoney = (value) => `$${roundMoney(value).toFixed(2)}`;

// Products can have an optional discountPrice; the lower price always wins
const getFinalPrice = (product) => {
  const price = Number(product.price) || 0;
  const discountPrice =
    product.discountPrice != null ? Number(product.discountPrice) : null;

  return discountPrice !== null && discountPrice < price
    ? discountPrice
    : price;
};

// Free delivery on orders of $35+, otherwise a flat $2.99 (nothing due on an empty cart)
const calculateDeliveryFee = (subtotal) =>
  subtotal > 0 && subtotal < FREE_DELIVERY_THRESHOLD ? DELIVERY_FEE : 0;

// Works with both older ({ value, ok }) and newer (document) findOneAndUpdate results
const unwrapFindOneAndUpdate = (result) => {
  if (
    result &&
    typeof result === 'object' &&
    'value' in result &&
    !('_id' in result)
  ) {
    return result.value;
  }

  return result;
};

// Better Auth stores the user and session _id values as ObjectIds, but older
// rows may use plain strings, so both shapes are checked.
const findUserById = async (userId) => {
  const id = typeof userId === 'string' ? userId.trim() : '';

  if (!id) return null;

  if (OBJECT_ID_PATTERN.test(id)) {
    const user = await userCollection.findOne({ _id: new ObjectId(id) });
    if (user) return user;
  }

  return userCollection.findOne({ _id: id });
};

const findSessionById = async (sessionId) => {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';

  if (!id) return null;

  if (OBJECT_ID_PATTERN.test(id)) {
    const session = await sessionCollection.findOne({ _id: new ObjectId(id) });
    if (session) return session;
  }

  return sessionCollection.findOne({ _id: id });
};

const normalizeRole = (role) => {
  const value = String(role || '').trim().toLowerCase();
  return value || 'customer';
};

// Managers are tied to a store through user.storeId / user.storeName (their
// primary store). A manager can also manage extra stores approved by an admin,
// listed in user.storeIds. Managers created before store assignment existed
// fall back to the main store.
const normalizeStoreId = (value) => String(value || '').trim();

const getAssignedStore = (user) => {
  const storeId = normalizeStoreId(user?.storeId) || DEFAULT_STORE.storeId;
  const storeName =
    String(user?.storeName || '').trim() ||
    (storeId === DEFAULT_STORE.storeId ? DEFAULT_STORE.storeName : storeId);

  return { storeId, storeName };
};

// Every store a manager can manage: primary store first, then extra stores in
// the order an admin approved them, with no duplicates.
const getAssignedStoreIds = (user) => {
  const ids = [getAssignedStore(user).storeId];

  if (Array.isArray(user?.storeIds)) {
    for (const value of user.storeIds) {
      const storeId = normalizeStoreId(value);
      if (storeId && !ids.includes(storeId)) ids.push(storeId);
    }
  }

  return ids;
};

const managerManagesStore = (user, storeId) =>
  getAssignedStoreIds(user).includes(normalizeStoreId(storeId));

// Resolves every store a manager can switch between from the store catalog.
const getManagerStores = async (user) => {
  const primary = getAssignedStore(user);
  const ids = getAssignedStoreIds(user);
  const docs = await storesCollection
    .find({ storeId: { $in: ids } })
    .toArray();
  const byId = new Map(docs.map((store) => [store.storeId, store]));

  return ids.map((storeId) => {
    const doc = byId.get(storeId);
    const isPrimary = storeId === primary.storeId;

    return {
      storeId,
      storeName:
        doc?.storeName ||
        (isPrimary ? primary.storeName : storeId),
      description: doc?.description || '',
      active: doc ? doc.active !== false : true,
      exists: Boolean(doc),
      isPrimary,
    };
  });
};

// Picks the store a manager asked for (the storeId query/body param) or their
// primary store. Store ids that are not assigned to the manager are rejected.
const resolveManagerStore = async (user, requestedStoreId = '') => {
  const stores = await getManagerStores(user);
  const wanted = normalizeStoreId(requestedStoreId);
  const store = wanted
    ? stores.find((item) => item.storeId === wanted)
    : stores[0];

  if (!store) {
    return {
      error: {
        status: 403,
        message: 'You can only manage stores that are assigned to you.',
      },
    };
  }

  return { store, stores };
};

// Accounts are active unless an admin deactivates them (older accounts have no
// "active" field at all, so only an explicit false / disabled counts as blocked).
const isUserActive = (user) =>
  Boolean(user) && user.active !== false && user.disabled !== true;

const toProfile = (user) => {
  const role = normalizeRole(user.role);
  const store =
    role === 'manager'
      ? getAssignedStore(user)
      : {
          storeId: String(user.storeId || '').trim(),
          storeName: String(user.storeName || '').trim(),
        };

  return {
    id: user._id.toString(),
    name: user.name || '',
    email: user.email || '',
    phone: user.phone || '',
    address: user.address || '',
    image: user.image || '',
    role,
    storeId: store.storeId,
    storeName: store.storeName,
  };
};

const sendAuthError = (res, error) =>
  res.status(error.status).json({ message: error.message });

// Reads the "Authorization: Bearer <jwt>" header from the request.
const readBearerToken = (req) => {
  const header = String(req.headers?.authorization || '').trim();

  if (!header) return null;

  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
};

// Verifies the JWT signature, issuer, audience, expiry, the matching Better Auth
// session and the user's real role in the database. Client-supplied user ids
// are never trusted anywhere on the API.
const authenticateRequest = async (req, { optional = false } = {}) => {
  const token = readBearerToken(req);

  if (token === null) {
    return optional
      ? { user: null }
      : { error: { status: 401, message: 'Please sign in to continue.' } };
  }

  if (!token) {
    return {
      error: { status: 401, message: 'Invalid session token. Please sign in again.' },
    };
  }

  if (!JWT_SECRET_KEY) {
    console.error('JWT_SECRET is missing from the server environment.');
    return {
      error: {
        status: 500,
        message: 'Authentication is not configured on the server.',
      },
    };
  }

  let payload;

  try {
    ({ payload } = await jwtVerify(token, JWT_SECRET_KEY, {
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
      algorithms: [JWT_ALGORITHM],
    }));
  } catch (error) {
    const expired = error?.code === 'ERR_JWT_EXPIRED';

    return {
      error: {
        status: 401,
        message: expired
          ? 'Your session has expired. Please sign in again.'
          : 'Invalid session token. Please sign in again.',
      },
    };
  }

  const userId = typeof payload.sub === 'string' ? payload.sub.trim() : '';
  const sessionId = typeof payload.sid === 'string' ? payload.sid.trim() : '';

  if (!userId || !sessionId || !OBJECT_ID_PATTERN.test(userId)) {
    return {
      error: { status: 401, message: 'Invalid session token. Please sign in again.' },
    };
  }

  const [user, session] = await Promise.all([
    findUserById(userId),
    findSessionById(sessionId),
  ]);

  const sessionExpiresAt = session?.expiresAt
    ? new Date(session.expiresAt).getTime()
    : 0;

  if (
    !session ||
    String(session.userId || '') !== userId ||
    !Number.isFinite(sessionExpiresAt) ||
    sessionExpiresAt <= Date.now()
  ) {
    return {
      error: {
        status: 401,
        message: 'Your session has expired. Please sign in again.',
      },
    };
  }

  if (!user) {
    return {
      error: {
        status: 401,
        message: 'Your account could not be found. Please sign in again.',
      },
    };
  }

  if (!isUserActive(user)) {
    return { error: { status: 403, message: INACTIVE_ACCOUNT_MESSAGE } };
  }

  // The signed role claim must still match the role stored in the database.
  if (normalizeRole(payload.role) !== normalizeRole(user.role)) {
    return {
      error: {
        status: 401,
        message: 'Your account permissions have changed. Please sign in again.',
      },
    };
  }

  return { user };
};

// Express middleware: requires a valid JWT session and attaches req.authUser.
const requireAuth = async (req, res, next) => {
  try {
    const auth = await authenticateRequest(req);

    if (auth.error) return sendAuthError(res, auth.error);

    req.authUser = auth.user;
    next();
  } catch (error) {
    console.error('Session verification error:', error?.message || error);
    res
      .status(401)
      .json({ message: 'Your session could not be verified. Please sign in again.' });
  }
};

// Express middleware: must run after requireAuth. Verifies the real database
// role loaded by requireAuth, never a role sent by the browser.
const requireRole = (...allowedRoles) => (req, res, next) => {
  if (!req.authUser) {
    return res.status(401).json({ message: 'Please sign in to continue.' });
  }

  const role = normalizeRole(req.authUser.role);

  if (!allowedRoles.includes(role)) {
    let message = 'You do not have permission to perform this action.';

    if (allowedRoles.length === 1 && allowedRoles[0] === 'admin') {
      message = 'Only admins can perform this action.';
    } else if (allowedRoles.length === 1 && allowedRoles[0] === 'manager') {
      message = 'Only store managers can perform this action.';
    } else if (allowedRoles.length === 1 && allowedRoles[0] === 'customer') {
      message = 'Only customers can perform this action.';
    }

    return res.status(403).json({ message });
  }

  next();
};

// Stores live in their own collection so admins can add, rename, deactivate and
// delete them. Every helper that needs the list of stores reads from here.
const getStoreCatalog = async ({ activeOnly = false } = {}) => {
  const filter = activeOnly ? { active: { $ne: false } } : {};
  const stores = await storesCollection.find(filter).toArray();

  return stores
    .map((store) => ({
      storeId: store.storeId,
      storeName: store.storeName,
      active: store.active !== false,
    }))
    .sort((a, b) => a.storeName.localeCompare(b.storeName));
};

const findStoreById = async (storeId) => {
  const id = String(storeId || '').trim();
  if (!id) return null;

  return storesCollection.findOne({ storeId: id });
};

// Products that belong to a deactivated store are hidden from the storefront
// and cannot be checked out.
const getInactiveStoreIds = async () => {
  const stores = await storesCollection
    .find({ active: false }, { projection: { storeId: 1 } })
    .toArray();

  return stores.map((store) => store.storeId);
};

const makeStoreId = async (storeName) => {
  const slug = String(storeName || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 36);
  const base = `store_${slug || 'shop'}`;
  let candidate = base;

  while (await storesCollection.findOne({ storeId: candidate })) {
    candidate = `${base}_${randomBytes(2).toString('hex')}`;
  }

  return candidate;
};

// Creates the stores collection entries the first time the server starts (and
// adopts any store that only exists on products or manager accounts yet).
const ensureStoresSeeded = async () => {
  const now = new Date();
  const candidates = new Map([
    [
      DEFAULT_STORE.storeId,
      { storeId: DEFAULT_STORE.storeId, storeName: DEFAULT_STORE.storeName },
    ],
  ]);

  const products = await productCollection
    .find({}, { projection: { storeId: 1, storeName: 1 } })
    .toArray();

  for (const product of products) {
    const storeId = String(product.storeId || '').trim();
    if (!storeId || candidates.has(storeId)) continue;

    candidates.set(storeId, {
      storeId,
      storeName: String(product.storeName || '').trim() || storeId,
    });
  }

  const users = await userCollection
    .find(
      { storeId: { $exists: true, $nin: ['', null] } },
      { projection: { storeId: 1, storeName: 1 } }
    )
    .toArray();

  for (const user of users) {
    const storeId = String(user.storeId || '').trim();
    if (!storeId || candidates.has(storeId)) continue;

    candidates.set(storeId, {
      storeId,
      storeName: String(user.storeName || '').trim() || storeId,
    });
  }

  for (const store of candidates.values()) {
    await storesCollection.updateOne(
      { storeId: store.storeId },
      {
        $setOnInsert: {
          storeId: store.storeId,
          storeName: store.storeName,
          description: '',
          active: true,
          createdAt: now,
          updatedAt: now,
        },
      },
      { upsert: true }
    );
  }
};

const storeOrderFilter = (storeId) => ({
  $or: [{ storeId }, { storeIds: storeId }],
});

const orderBelongsToStore = (order, storeId) =>
  order?.storeId === storeId ||
  (Array.isArray(order?.storeIds) && order.storeIds.includes(storeId));

const sumOrderRevenue = (orders) =>
  roundMoney(
    orders
      .filter((order) => order.status !== 'Cancelled')
      .reduce((sum, order) => sum + (Number(order.totalAmount) || 0), 0)
  );

const hasAtMostTwoDecimals = (value) =>
  Math.abs(value * 100 - Math.round(value * 100)) < 1e-6;

// Monday-to-Sunday sales for the current week (UTC), excluding cancelled orders
const startOfUtcWeek = (date = new Date()) => {
  const start = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
  );
  const day = start.getUTCDay();
  start.setUTCDate(start.getUTCDate() + (day === 0 ? -6 : 1 - day));
  return start;
};

// Aggregation expressions shared by the dashboard analytics pipelines
const orderAmountExpr = {
  $convert: { input: '$totalAmount', to: 'double', onError: 0, onNull: 0 },
};
const productStockExpr = {
  $convert: { input: '$stock', to: 'double', onError: 0, onNull: 0 },
};
const normalizedRoleExpr = {
  $let: {
    vars: {
      role: {
        $toLower: {
          $trim: { input: { $toString: { $ifNull: ['$role', ''] } } },
        },
      },
    },
    in: { $cond: [{ $eq: ['$$role', ''] }, 'customer', '$$role'] },
  },
};

// Pipeline stages: daily sales totals for the current UTC week (Mon-Sun),
// excluding cancelled orders
const weeklySalesPipeline = (now = new Date()) => {
  const start = startOfUtcWeek(now);
  const end = new Date(start.getTime() + 7 * 86400000);

  return [
    {
      $match: {
        status: { $ne: 'Cancelled' },
        createdAt: { $gte: start, $lt: end },
      },
    },
    {
      $group: {
        _id: {
          $dateToString: {
            format: '%Y-%m-%d',
            date: '$createdAt',
            timezone: 'UTC',
          },
        },
        sales: { $sum: orderAmountExpr },
      },
    },
  ];
};

// Pipeline stages: revenue + order count grouped by month for the last
// `monthCount` UTC months (cancelled orders excluded, matching Total Revenue)
const monthlyRevenuePipeline = (now = new Date(), monthCount = 6) => {
  const start = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (monthCount - 1), 1)
  );
  const end = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)
  );

  return [
    {
      $match: {
        status: { $ne: 'Cancelled' },
        createdAt: { $gte: start, $lt: end },
      },
    },
    {
      $group: {
        _id: {
          $dateToString: {
            format: '%Y-%m',
            date: '$createdAt',
            timezone: 'UTC',
          },
        },
        revenue: { $sum: orderAmountExpr },
        orders: { $sum: 1 },
      },
    },
  ];
};

// Turns aggregated day rows ({ _id: 'YYYY-MM-DD', sales }) into the 7-day
// Monday-to-Sunday buckets the dashboard chart expects (empty days = 0).
const buildWeeklySales = (dailyRows = [], now = new Date()) => {
  const start = startOfUtcWeek(now);
  const salesByDay = new Map(
    dailyRows.map((row) => [row._id, Number(row.sales) || 0])
  );

  return WEEKDAY_LABELS.map((day, index) => {
    const date = new Date(start.getTime() + index * 86400000);
    const key = date.toISOString().slice(0, 10);
    return { day, date: key, sales: roundMoney(salesByDay.get(key) || 0) };
  });
};

// Turns aggregated month rows ({ _id: 'YYYY-MM', revenue, orders }) into the
// last six months (oldest first, current month last).
const buildMonthlyRevenue = (monthlyRows = [], now = new Date(), monthCount = 6) => {
  const rowsByMonth = new Map(monthlyRows.map((row) => [row._id, row]));
  const buckets = [];

  for (let offset = monthCount - 1; offset >= 0; offset -= 1) {
    const date = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, 1)
    );
    const key = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
    const row = rowsByMonth.get(key);

    buckets.push({
      key,
      month: MONTH_LABELS[date.getUTCMonth()],
      year: date.getUTCFullYear(),
      revenue: roundMoney(row?.revenue || 0),
      orders: Number(row?.orders) || 0,
    });
  }

  return buckets;
};

/* ---------- Categories (MongoDB-backed, manager request → admin approval) ---------- */

const normalizeCategoryName = (value) =>
  String(value ?? '').trim().replace(/\s+/g, ' ');

const getCategoryNameKey = (name) => normalizeCategoryName(name).toLowerCase();

const parseCategoryName = (value) => {
  const name = normalizeCategoryName(value);

  if (name.length < 2 || name.length > CATEGORY_NAME_MAX_LENGTH) {
    return {
      error: `Category name must be between 2 and ${CATEGORY_NAME_MAX_LENGTH} characters.`,
    };
  }

  if (!CATEGORY_NAME_PATTERN.test(name)) {
    return {
      error: `Category name may only use letters, numbers, spaces and these symbols: & ' . -`,
    };
  }

  const nameKey = getCategoryNameKey(name);

  // "All" is the storefront's pseudo-filter for every category
  if (nameKey === 'all') {
    return { error: 'That category name is reserved.' };
  }

  return { name, nameKey };
};

const makeCategorySlug = async (name) => {
  const base =
    getCategoryNameKey(name)
      .replace(/&/g, 'and')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'category';
  let slug = base;

  while (await categoriesCollection.findOne({ slug })) {
    slug = `${base}-${randomBytes(2).toString('hex')}`;
  }

  return slug;
};

// Seeds the default categories as approved and adopts any category already used
// by products, so existing catalogs keep working as soon as the collection is
// introduced.
const ensureCategoriesSeeded = async () => {
  await categoriesCollection.createIndex({ nameKey: 1 }, { unique: true });
  await categoriesCollection.createIndex({ status: 1, name: 1 });

  const productCategories = await productCollection.distinct('category');
  const candidates = new Map();

  for (const rawName of [...DEFAULT_CATEGORY_NAMES, ...productCategories]) {
    const name = normalizeCategoryName(rawName);
    const nameKey = getCategoryNameKey(name);

    if (name.length < 2 || !nameKey || candidates.has(nameKey)) continue;

    // Seed names come first, so they win on casing
    candidates.set(nameKey, name);
  }

  const now = new Date();

  for (const [nameKey, name] of candidates.entries()) {
    const existing = await categoriesCollection.findOne({ nameKey });
    if (existing) continue;

    try {
      await categoriesCollection.insertOne({
        name,
        nameKey,
        slug: await makeCategorySlug(name),
        status: 'approved',
        requestedByUserId: null,
        reviewedByUserId: null,
        reviewedAt: now,
        rejectionReason: '',
        createdAt: now,
        updatedAt: now,
      });
    } catch (error) {
      // Another process seeded the same category at the same time
      if (error?.code !== 11000) throw error;
    }
  }
};

const getApprovedCategoryNames = async () => {
  const categories = await categoriesCollection
    .find({ status: 'approved' }, { projection: { name: 1 } })
    .sort({ name: 1, _id: 1 })
    .toArray();

  return categories.map((category) => category.name);
};

const toCategoryDto = (category, usersById = new Map()) => {
  const requester = category.requestedByUserId
    ? usersById.get(String(category.requestedByUserId)) || null
    : null;
  const reviewer = category.reviewedByUserId
    ? usersById.get(String(category.reviewedByUserId)) || null
    : null;

  return {
    _id: category._id.toString(),
    name: category.name,
    slug: category.slug || '',
    status: category.status,
    requestedByUserId: category.requestedByUserId || null,
    requestedByName: requester?.name || '',
    requestedByEmail: requester?.email || '',
    reviewedByUserId: category.reviewedByUserId || null,
    reviewedByName: reviewer?.name || '',
    reviewedByEmail: reviewer?.email || '',
    reviewedAt: category.reviewedAt || null,
    rejectionReason: category.rejectionReason || '',
    createdAt: category.createdAt || null,
    updatedAt: category.updatedAt || null,
  };
};

const resolveCategoryUsers = async (categories = []) => {
  const ids = [
    ...new Set(
      categories
        .flatMap((category) => [
          category.requestedByUserId,
          category.reviewedByUserId,
        ])
        .map((id) => String(id || '').trim())
        .filter(Boolean)
    ),
  ];
  const usersById = new Map();

  await Promise.all(
    ids.map(async (id) => {
      const user = await findUserById(id);
      if (user) {
        usersById.set(id, {
          name: user.name || '',
          email: user.email || '',
        });
      }
    })
  );

  return usersById;
};

const CATEGORY_STATUS_RANK = { pending: 0, rejected: 1, approved: 2 };

const sortCategoriesForStaff = (categories = []) =>
  [...categories].sort((a, b) => {
    const rankDiff =
      (CATEGORY_STATUS_RANK[a.status] ?? 3) -
      (CATEGORY_STATUS_RANK[b.status] ?? 3);

    return rankDiff !== 0
      ? rankDiff
      : String(a.name).localeCompare(String(b.name));
  });

// Validates the Add / Edit Product form against the approved categories stored
// in MongoDB. Store fields are never taken from the browser.
const parseProductPayload = (body = {}, allowedCategories = []) => {
  const name = String(body.name ?? '').trim();
  if (name.length < 2 || name.length > 100) {
    return { error: 'Product name must be between 2 and 100 characters.' };
  }

  const category = normalizeCategoryName(body.category ?? '');
  if (!category) {
    return { error: 'Please choose a category.' };
  }
  if (!Array.isArray(allowedCategories) || allowedCategories.length === 0) {
    return {
      error:
        'No approved categories are available yet. Ask an admin to approve a category first.',
    };
  }
  if (!allowedCategories.includes(category)) {
    return { error: 'Please choose an approved category.' };
  }

  const price = Number(body.price);
  if (!Number.isFinite(price) || price <= 0 || price > 100000) {
    return { error: 'Regular price must be greater than 0 and at most 100000.' };
  }
  if (!hasAtMostTwoDecimals(price)) {
    return { error: 'Regular price can have at most 2 decimal places.' };
  }

  const rawDiscount = body.discountPrice;
  let discountPrice = null;

  if (
    rawDiscount !== undefined &&
    rawDiscount !== null &&
    String(rawDiscount).trim() !== ''
  ) {
    discountPrice = Number(rawDiscount);

    if (
      !Number.isFinite(discountPrice) ||
      discountPrice <= 0 ||
      discountPrice > 100000
    ) {
      return {
        error: 'Discount price must be greater than 0 and at most 100000.',
      };
    }
    if (!hasAtMostTwoDecimals(discountPrice)) {
      return { error: 'Discount price can have at most 2 decimal places.' };
    }
    if (discountPrice >= price) {
      return { error: 'Discount price must be lower than the regular price.' };
    }
  }

  const unit = String(body.unit ?? '').trim();
  if (unit.length < 1 || unit.length > 20) {
    return {
      error: 'Unit must be between 1 and 20 characters (e.g. 500g, 1kg, 12 pcs).',
    };
  }

  const stockText = String(body.stock ?? '').trim();
  if (!/^\d+$/.test(stockText)) {
    return { error: 'Stock quantity must be a whole number (0 or more).' };
  }
  const stock = Number(stockText);
  if (!Number.isSafeInteger(stock) || stock > 100000) {
    return { error: 'Stock quantity must be between 0 and 100000.' };
  }

  const image = String(body.image ?? '').trim();
  if (!image) {
    return { error: 'Please upload a product image.' };
  }
  if (!IMAGE_URL_PATTERN.test(image) || image.length > 500) {
    return { error: 'Product image must be a valid http(s) image URL.' };
  }

  const description = String(body.description ?? '').trim();
  if (description.length < 5 || description.length > 600) {
    return { error: 'Description must be between 5 and 600 characters.' };
  }

  return {
    values: {
      name,
      category,
      price: roundMoney(price),
      discountPrice: discountPrice === null ? null : roundMoney(discountPrice),
      unit,
      stock,
      image,
      description,
    },
  };
};

/* ---------- Stock lifecycle (ledger, atomic deduction, restore) ---------- */

const toStockNumber = (value) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
};

// Append-only stock ledger. Every change to products.stock (order deduction,
// cancellation restore, manual edit) is recorded here with the before/after
// values, the order (when relevant) and the actor who caused it.
const recordStockMovement = async ({
  productId = null,
  storeId = '',
  productName = '',
  orderId = null,
  orderNumber = null,
  type,
  quantityDelta = 0,
  previousStock = 0,
  newStock = 0,
  actorId = null,
  actorRole = 'system',
  note = '',
  createdAt = new Date(),
}) => {
  await stockMovementsCollection.insertOne({
    productId: productId ? String(productId) : null,
    storeId: storeId || '',
    productName: productName || '',
    orderId: orderId ? String(orderId) : null,
    orderNumber: orderNumber || null,
    type,
    quantityDelta: Number(quantityDelta) || 0,
    previousStock: Number(previousStock) || 0,
    newStock: Number(newStock) || 0,
    actorId: actorId ? String(actorId) : null,
    actorRole,
    note: note || '',
    createdAt,
  });
};

// Atomically takes `quantity` units off one product. The stock >= quantity
// filter means two checkouts can never sell the same last unit.
const decrementProductStock = async (productId, quantity, now = new Date()) => {
  const id = String(productId || '').trim();
  const amount = toStockNumber(quantity);

  if (!OBJECT_ID_PATTERN.test(id) || amount < 1) {
    return { ok: false, reason: 'invalid' };
  }

  const previous = unwrapFindOneAndUpdate(
    await productCollection.findOneAndUpdate(
      { _id: new ObjectId(id), stock: { $gte: amount } },
      { $inc: { stock: -amount }, $set: { updatedAt: now } },
      { returnDocument: 'before' }
    )
  );

  if (previous) {
    const previousStock = toStockNumber(previous.stock);

    return {
      ok: true,
      product: previous,
      previousStock,
      newStock: previousStock - amount,
    };
  }

  const existing = await productCollection.findOne({ _id: new ObjectId(id) });

  if (!existing) {
    return { ok: false, reason: 'not_found' };
  }

  return {
    ok: false,
    reason: 'insufficient_stock',
    product: existing,
    available: toStockNumber(existing.stock),
    previousStock: toStockNumber(existing.stock),
  };
};

// Puts back stock reserved by reserveStockForOrder when the order itself could
// not be saved. No ledger entries exist for these units yet.
const releaseReservedStock = async (reserved = []) => {
  for (const entry of reserved) {
    await productCollection
      .updateOne(
        { _id: new ObjectId(entry.productId) },
        { $inc: { stock: entry.quantity }, $set: { updatedAt: new Date() } }
      )
      .catch((error) => console.error('Reserved stock rollback error:', error));
  }
};

// Decrements every line item. If any line cannot be reserved, the lines that
// were already decremented are put back so an order never half-reserves stock.
const reserveStockForOrder = async (items = [], now = new Date()) => {
  const reserved = [];

  for (const item of items) {
    const quantity = toStockNumber(item?.quantity);
    let result;

    try {
      result = await decrementProductStock(item?.productId, quantity, now);
    } catch (error) {
      console.error('Stock reservation error:', error);
      result = { ok: false, reason: 'error' };
    }

    if (!result.ok) {
      await releaseReservedStock(reserved);

      return {
        ok: false,
        reason: result.reason,
        item,
        available: result.available,
        product: result.product || null,
      };
    }

    reserved.push({
      productId: String(item.productId),
      productName: result.product?.name || item.name || '',
      storeId: result.product?.storeId || item.storeId || '',
      quantity,
      previousStock: result.previousStock,
      newStock: result.newStock,
    });
  }

  return { ok: true, reserved };
};

const logReservedStockMovements = async (
  reserved = [],
  { orderId, orderNumber, actorId, actorRole, note, now = new Date() }
) => {
  for (const entry of reserved) {
    await recordStockMovement({
      productId: entry.productId,
      storeId: entry.storeId,
      productName: entry.productName,
      orderId,
      orderNumber,
      type: 'order',
      quantityDelta: -entry.quantity,
      previousStock: entry.previousStock,
      newStock: entry.newStock,
      actorId,
      actorRole,
      note,
      createdAt: now,
    });
  }
};

// Counts one coupon redemption for an order, exactly once. The order flag is
// claimed first so retries can never increment usedCount twice.
const countCouponUsageForOrder = async (
  orderId,
  couponCode,
  now = new Date()
) => {
  if (!OBJECT_ID_PATTERN.test(String(orderId || '')) || !couponCode) {
    return false;
  }

  const claimed = unwrapFindOneAndUpdate(
    await ordersCollection.findOneAndUpdate(
      {
        _id: new ObjectId(orderId),
        couponCode,
        couponUsageCounted: { $ne: true },
        couponUsageReleasedAt: null,
      },
      {
        $set: {
          couponUsageCounted: true,
          couponUsageCountedAt: now,
          updatedAt: now,
        },
      },
      { returnDocument: 'after' }
    )
  );

  if (!claimed) return false;

  try {
    const result = await couponsCollection.updateOne(
      { code: couponCode },
      { $inc: { usedCount: 1 }, $set: { updatedAt: now } }
    );

    if (!result.matchedCount) {
      // The coupon was deleted in the meantime
      await ordersCollection.updateOne(
        { _id: claimed._id },
        {
          $set: { couponUsageCounted: false, updatedAt: now },
          $unset: { couponUsageCountedAt: '' },
        }
      );
      return false;
    }

    return true;
  } catch (error) {
    await ordersCollection
      .updateOne(
        { _id: claimed._id, couponUsageReleasedAt: null },
        {
          $set: { couponUsageCounted: false },
          $unset: { couponUsageCountedAt: '' },
        }
      )
      .catch(() => {});
    throw error;
  }
};

const releaseCouponUsageForOrder = async (order, now = new Date()) => {
  if (!order?._id || !order.couponCode) return false;

  const claimed = unwrapFindOneAndUpdate(
    await ordersCollection.findOneAndUpdate(
      {
        _id: order._id,
        couponUsageCounted: true,
        couponUsageReleasedAt: null,
      },
      { $set: { couponUsageReleasedAt: now, updatedAt: now } },
      { returnDocument: 'before' }
    )
  );

  if (!claimed) return false;

  await couponsCollection.updateOne(
    { code: claimed.couponCode, usedCount: { $gt: 0 } },
    { $inc: { usedCount: -1 }, $set: { updatedAt: now } }
  );

  return true;
};

// Restores the stock deducted for an order, exactly once. Orders that were
// created before stock tracking existed, or whose payment succeeded without
// enough stock (stockIssue), have no stockDeductedAt date and are untouched.
const restoreOrderStock = async (
  order,
  { actorId = null, actorRole = 'system', note = '' } = {},
  now = new Date()
) => {
  if (!order?._id || !order.stockDeductedAt) return false;

  const claimed = unwrapFindOneAndUpdate(
    await ordersCollection.findOneAndUpdate(
      {
        _id: order._id,
        stockDeductedAt: { $type: 'date' },
        stockRestoredAt: null,
      },
      { $set: { stockRestoredAt: now, updatedAt: now } },
      { returnDocument: 'before' }
    )
  );

  if (!claimed) return false;

  const items = Array.isArray(claimed.items) ? claimed.items : [];

  for (const item of items) {
    const productId = String(item?.productId || '').trim();
    const quantity = toStockNumber(item?.quantity);

    if (!OBJECT_ID_PATTERN.test(productId) || quantity < 1) continue;

    const previous = unwrapFindOneAndUpdate(
      await productCollection.findOneAndUpdate(
        { _id: new ObjectId(productId) },
        { $inc: { stock: quantity }, $set: { updatedAt: now } },
        { returnDocument: 'before' }
      )
    );

    // Deleted products have nothing left to restore
    if (!previous) continue;

    const previousStock = toStockNumber(previous.stock);

    await recordStockMovement({
      productId,
      storeId: previous.storeId || claimed.storeId || item.storeId || '',
      productName: previous.name || item.name || '',
      orderId: claimed._id,
      orderNumber: claimed.orderNumber || null,
      type: 'restore',
      quantityDelta: quantity,
      previousStock,
      newStock: previousStock + quantity,
      actorId,
      actorRole,
      note: note || 'Stock restored because the order was cancelled',
      createdAt: now,
    });
  }

  return true;
};

// Cancelling an order does both reversals: stock goes back to the products and
// a counted coupon redemption is released. Both steps are idempotent.
const restoreOrderStockAndCoupon = async (order, context = {}) => {
  const now = new Date();
  const stockRestored = await restoreOrderStock(order, context, now);
  const couponReleased = await releaseCouponUsageForOrder(order, now);

  return { stockRestored, couponReleased };
};

// Online payments reserve stock when the payment is first validated as paid.
// If the stock ran out while the shopper was on the gateway, the shortage is
// recorded on the order (stockIssue) and nothing is left half-deducted.
const reserveStockOnOnlinePaymentSuccess = async (order, now = new Date()) => {
  if (order.stockDeductedAt || order.stockIssue === true) return order;

  const reservation = await reserveStockForOrder(order.items || [], now);

  if (!reservation.ok) {
    const failedItem = reservation.item || {};
    const available = toStockNumber(reservation.available);
    const reason =
      reservation.reason === 'not_found'
        ? `${failedItem.name || 'A product'} in this order is no longer available.`
        : reservation.reason === 'insufficient_stock'
          ? `Only ${available} left in stock for ${failedItem.name || 'a product'} when payment completed.`
          : 'Stock could not be reserved for this order.';

    const updated = unwrapFindOneAndUpdate(
      await ordersCollection.findOneAndUpdate(
        { _id: order._id, stockDeductedAt: null },
        {
          $set: {
            stockIssue: true,
            stockIssueAt: now,
            stockIssueReason: reason,
            stockDeductedAt: null,
            stockRestoredAt: null,
            updatedAt: now,
          },
        },
        { returnDocument: 'after' }
      )
    );

    await recordStockMovement({
      productId: failedItem.productId || null,
      storeId: failedItem.storeId || order.storeId || '',
      productName: failedItem.name || '',
      orderId: order._id,
      orderNumber: order.orderNumber || null,
      type: 'stock_shortage',
      quantityDelta: 0,
      previousStock: available,
      newStock: available,
      actorId: order.userId || null,
      actorRole: 'system',
      note: `Paid order could not reserve stock: ${reason}`,
      createdAt: now,
    }).catch((error) => console.error('Stock shortage log error:', error));

    return updated || order;
  }

  let claimed;

  try {
    claimed = unwrapFindOneAndUpdate(
      await ordersCollection.findOneAndUpdate(
        {
          _id: order._id,
          stockDeductedAt: null,
          stockRestoredAt: null,
          stockIssue: { $ne: true },
        },
        {
          $set: {
            stockDeductedAt: now,
            stockRestoredAt: null,
            stockIssue: false,
            stockIssueAt: null,
            stockIssueReason: '',
            updatedAt: now,
          },
        },
        { returnDocument: 'after' }
      )
    );
  } catch (error) {
    await releaseReservedStock(reservation.reserved);
    throw error;
  }

  if (!claimed) {
    // The order changed underneath us: give the reserved units back
    await releaseReservedStock(reservation.reserved);
    return ordersCollection.findOne({ _id: order._id });
  }

  await logReservedStockMovements(reservation.reserved, {
    orderId: claimed._id,
    orderNumber: claimed.orderNumber,
    actorId: claimed.userId || null,
    actorRole: 'system',
    note: 'Stock deducted after successful online payment',
    now,
  }).catch((error) => console.error('Stock movement log error:', error));

  return claimed;
};

// Confirmed orders empty the shopper's saved cart on the server as well, so a
// closed tab or a second device can never re-order the same items.
const clearCartForUser = async (userId, now = new Date()) => {
  const id = String(userId || '').trim();
  if (!id) return false;

  const result = await cartsCollection.updateOne(
    { userId: id },
    { $set: { items: [], updatedAt: now } }
  );

  return result.matchedCount > 0;
};

// Manual stock edits from the product forms are logged with the same ledger.
const logManualStockAdjustment = async ({
  product,
  previousStock,
  newStock,
  actorId,
  actorRole,
  note,
}) => {
  if (previousStock === newStock) return;

  await recordStockMovement({
    productId: product._id,
    storeId: product.storeId || '',
    productName: product.name || '',
    type: 'manual_adjustment',
    quantityDelta: newStock - previousStock,
    previousStock,
    newStock,
    actorId,
    actorRole,
    note,
  });
};

const isCouponExpired = (coupon, now = new Date()) => {
  const expiryDate = String(coupon?.expiryDate || '').trim();

  if (!expiryDate) return false;

  // A coupon stays valid through the end of its expiry day (UTC).
  return expiryDate < now.toISOString().slice(0, 10);
};

const getCouponUsageLimit = (coupon) => {
  const limit = coupon?.usageLimit;
  return Number.isInteger(limit) && limit > 0 ? limit : null;
};

const isCouponUsedUp = (coupon) => {
  const limit = getCouponUsageLimit(coupon);
  return limit !== null && (Number(coupon.usedCount) || 0) >= limit;
};

const isValidCouponDate = (value) => {
  if (!COUPON_DATE_PATTERN.test(value)) return false;

  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));

  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
};

// Validates a store name/description payload. With partial=true every field is
// optional (used when editing an existing store).
const parseStorePayload = (body = {}, { partial = false } = {}) => {
  const values = {};

  if (!partial || body.storeName !== undefined) {
    const storeName = String(body.storeName ?? '').trim().replace(/\s+/g, ' ');
    if (storeName.length < 2 || storeName.length > 60) {
      return { error: 'Store name must be between 2 and 60 characters.' };
    }
    values.storeName = storeName;
  }

  if (!partial || body.description !== undefined) {
    const description = String(body.description ?? '').trim();
    if (description.length > 200) {
      return { error: 'Description cannot be longer than 200 characters.' };
    }
    values.description = description;
  }

  if (body.active !== undefined) {
    if (typeof body.active !== 'boolean') {
      return { error: 'active must be true or false.' };
    }
    values.active = body.active;
  }

  if (Object.keys(values).length === 0) {
    return { error: 'Choose at least one field to update.' };
  }

  return { values };
};

const toAdminCoupon = (coupon) => {
  const usageLimit = getCouponUsageLimit(coupon);
  const usedCount = Math.max(Number(coupon.usedCount) || 0, 0);

  return {
    _id: coupon._id.toString(),
    code: coupon.code,
    type: coupon.type,
    value: Number(coupon.value) || 0,
    minOrder: Number(coupon.minOrder) || 0,
    description: coupon.description || '',
    expiryDate: coupon.expiryDate || null,
    usageLimit,
    usedCount,
    expired: isCouponExpired(coupon),
    usedUp: usageLimit !== null && usedCount >= usageLimit,
    active: Boolean(coupon.active),
    isSample: Boolean(coupon.isSample),
    createdAt: coupon.createdAt || null,
    updatedAt: coupon.updatedAt || null,
  };
};

const buildManagerSummary = (
  user,
  store,
  products,
  orders,
  assignedStores = null
) => {
  const storeProducts = products.filter(
    (product) => product.storeId === store.storeId
  );
  const storeOrders = orders.filter((order) =>
    orderBelongsToStore(order, store.storeId)
  );
  const stores = (assignedStores || [store]).map((item) => ({
    storeId: item.storeId,
    storeName: item.storeName,
    active: item.active !== false,
    isPrimary: item.storeId === store.storeId,
  }));

  return {
    id: user._id.toString(),
    name: user.name || '',
    email: user.email || '',
    phone: user.phone || '',
    image: user.image || '',
    storeId: store.storeId,
    storeName: store.storeName,
    storeIds: stores.map((item) => item.storeId),
    stores,
    explicitlyAssigned: Boolean(String(user.storeId || '').trim()),
    active: isUserActive(user),
    productCount: storeProducts.length,
    orderCount: storeOrders.length,
    revenue: sumOrderRevenue(storeOrders),
    createdAt: user.createdAt || null,
  };
};

const getNumericOrderSuffix = (orderNumber) => {
  const numeric = Number(String(orderNumber || '').replace(/[^0-9]/g, ''));
  return Number.isFinite(numeric) ? numeric : 0;
};

// Atomic counter so two customers checking out at once never share an order number
const getNextOrderNumber = async () => {
  const result = await countersCollection.findOneAndUpdate(
    { _id: 'orderNumber' },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after' }
  );
  const counter = unwrapFindOneAndUpdate(result);
  const seq = Number(counter?.seq);

  if (!Number.isFinite(seq) || seq <= 0) {
    throw new Error('Could not generate an order number');
  }

  return `ORD-${seq}`;
};

// Make sure new orders start at ORD-2001+ and never collide with seeded orders
const ensureOrderCounter = async () => {
  const existingOrders = await ordersCollection
    .find({}, { projection: { orderNumber: 1 } })
    .toArray();

  let highest = 2000;
  for (const order of existingOrders) {
    highest = Math.max(highest, getNumericOrderSuffix(order.orderNumber));
  }

  await countersCollection.updateOne(
    { _id: 'orderNumber' },
    { $max: { seq: highest } },
    { upsert: true }
  );
};

const makeTransactionId = () => {
  const stamp = Date.now().toString(36).toUpperCase();
  const suffix = randomBytes(3).toString('hex').toUpperCase();
  return `TXN-${stamp}-${suffix}`;
};

// Returns { discount } or { error } for a coupon against the current subtotal
const evaluateCoupon = (coupon, subtotal, now = new Date()) => {
  if (isCouponExpired(coupon, now)) {
    return { error: `Coupon ${coupon.code} has expired.` };
  }

  if (isCouponUsedUp(coupon)) {
    return { error: `Coupon ${coupon.code} has reached its usage limit.` };
  }

  const minOrder = Number(coupon.minOrder) || 0;

  if (subtotal < minOrder) {
    return {
      error: `${coupon.code} needs a minimum order of ${formatMoney(minOrder)}. Add ${formatMoney(minOrder - subtotal)} more to use it.`,
    };
  }

  const value = Number(coupon.value) || 0;
  const rawDiscount =
    coupon.type === 'percent' ? subtotal * (value / 100) : value;
  const discount = roundMoney(Math.min(Math.max(rawDiscount, 0), subtotal));

  return { discount };
};

const toPublicCoupon = (coupon, discount) => ({
  code: coupon.code,
  type: coupon.type,
  value: Number(coupon.value) || 0,
  minOrder: Number(coupon.minOrder) || 0,
  description: coupon.description || '',
  discount,
});

/* ---------- Image uploads (imgbb) ---------- */

// Multer keeps the uploaded file in memory so it can be forwarded to imgbb
const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES, files: 1 },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_IMAGE_TYPES.includes(file.mimetype)) {
      const error = new Error('Unsupported image type');
      error.code = 'UNSUPPORTED_IMAGE_TYPE';
      return cb(error);
    }

    cb(null, true);
  },
});

// Runs multer and turns its errors into friendly JSON responses
const handleImageUpload = (req, res, next) => {
  imageUpload.single('image')(req, res, (error) => {
    if (!error) return next();

    if (error instanceof multer.MulterError) {
      if (error.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({
          message: `Image is too large. The maximum size is ${MAX_IMAGE_MB} MB.`,
        });
      }

      return res.status(400).json({
        message: 'Could not read the uploaded image. Please attach one image file in the "image" field.',
      });
    }

    if (error?.code === 'UNSUPPORTED_IMAGE_TYPE') {
      return res.status(400).json({
        message: 'Only JPG, PNG, WEBP or GIF images are allowed.',
      });
    }

    next(error);
  });
};

// Checks the file's first bytes so a renamed file can't sneak past the type check
const detectImageType = (buffer) => {
  if (!buffer || buffer.length < 12) return null;

  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }

  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return 'image/png';
  }

  const header = buffer.subarray(0, 12).toString('latin1');

  if (header.startsWith('GIF87a') || header.startsWith('GIF89a')) {
    return 'image/gif';
  }

  if (header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP') {
    return 'image/webp';
  }

  return null;
};

const toUploadPurpose = (value) => {
  const purpose = String(value || '').trim().toLowerCase();
  return UPLOAD_PURPOSES.includes(purpose) ? purpose : 'general';
};

// Sends the image bytes to imgbb and returns the hosted URLs
const uploadImageToImgBB = async ({ buffer, filename, purpose }) => {
  const apiKey = String(process.env.IMGBB_API_KEY || '').trim();

  if (!apiKey) {
    const error = new Error('Image uploads are not configured on the server yet.');
    error.status = 500;
    throw error;
  }

  // imgbb wants a short name without the file extension
  const baseName = String(filename || 'image')
    .replace(/\.[^.]+$/, '')
    .replace(/[^a-z0-9_-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);

  const formData = new FormData();
  formData.append('key', apiKey);
  formData.append('image', buffer.toString('base64'));
  formData.append('name', `${purpose}-${baseName || 'image'}`.slice(0, 100));

  let response;

  try {
    response = await fetch(IMGBB_UPLOAD_URL, {
      method: 'POST',
      body: formData,
      signal: AbortSignal.timeout(30000),
    });
  } catch (error) {
    console.error('imgbb request error:', error?.message || error);
    const uploadError = new Error(
      'Could not reach the image hosting service. Please try again.'
    );
    uploadError.status = 502;
    throw uploadError;
  }

  const result = await response.json().catch(() => ({}));
  const hosted = result?.data;

  if (!response.ok || !result?.success || !hosted?.url) {
    console.error(
      'imgbb upload failed:',
      response.status,
      result?.error?.message || result?.status_txt || 'Unknown error'
    );
    const uploadError = new Error('Image upload failed. Please try again.');
    uploadError.status = 502;
    throw uploadError;
  }

  return {
    url: hosted.url,
    displayUrl: hosted.display_url || hosted.url,
    thumbUrl: hosted.thumb?.url || hosted.url,
    deleteUrl: hosted.delete_url || '',
  };
};

// Validates the uploaded file, sends it to imgbb and returns the hosted details
const processImageUpload = async (file, purposeValue) => {
  if (!file) {
    const error = new Error('Please choose an image file to upload.');
    error.status = 400;
    throw error;
  }

  if (!detectImageType(file.buffer)) {
    const error = new Error(
      'That file is not a valid image. Please choose a JPG, PNG, WEBP or GIF image.'
    );
    error.status = 400;
    throw error;
  }

  return uploadImageToImgBB({
    buffer: file.buffer,
    filename: file.originalname,
    purpose: toUploadPurpose(purposeValue),
  });
};

// Shared error responder for the upload routes
const sendUploadError = (res, error, fallbackMessage) => {
  const status = error?.status || 500;

  if (status >= 500) {
    console.error('Image upload error:', error?.message || error);
  }

  res.status(status).json({
    message: error?.status ? error.message : fallbackMessage,
  });
};

/* ---------- Products ---------- */

app.get('/products', async (req, res) => {
  try {
    // Products from deactivated stores stay in the database but leave the storefront
    const inactiveStoreIds = await getInactiveStoreIds();
    const filter = inactiveStoreIds.length
      ? { storeId: { $nin: inactiveStoreIds } }
      : {};
    const products = await productCollection.find(filter).toArray();
    res.send(products);
  } catch (error) {
    console.error('Products error:', error);
    res.status(500).json({ message: 'Failed to load products' });
  }
});

// Public list of approved categories for the storefront (home aisle strip and
// shop filters). Pending or rejected requests are never exposed here.
app.get('/api/categories', async (req, res) => {
  try {
    const categories = await categoriesCollection
      .find({ status: 'approved' }, { projection: { name: 1 } })
      .sort({ name: 1, _id: 1 })
      .toArray();

    res.json({
      categories: categories.map((category) => ({
        _id: category._id.toString(),
        name: category.name,
      })),
    });
  } catch (error) {
    console.error('Categories error:', error);
    res.status(500).json({ message: 'Failed to load categories' });
  }
});

// Uploads one image file (multipart field "image") to imgbb and returns its URL.
// Used for profile pictures and product images so the browser never sees the API key.
// Sign-up needs to upload a profile photo before an account exists, so a
// profile upload is allowed without a token. Product images require a signed-in
// admin or store manager, and any invalid token that is sent is rejected.
app.post('/api/uploads/image', handleImageUpload, async (req, res) => {
  try {
    const purpose = toUploadPurpose(req.body?.purpose);
    const auth = await authenticateRequest(req, { optional: true });
    if (auth.error) return sendAuthError(res, auth.error);

    const user = auth.user;
    const role = user ? normalizeRole(user.role) : '';

    if (purpose === 'product') {
      if (!user) {
        return res.status(401).json({ message: 'Please sign in to continue.' });
      }
      if (!['admin', 'manager'].includes(role)) {
        return res
          .status(403)
          .json({ message: 'Only admins and store managers can upload product images.' });
      }
    } else if (purpose !== 'profile' && !user) {
      return res.status(401).json({ message: 'Please sign in to continue.' });
    }

    const image = await processImageUpload(req.file, purpose);
    res.status(201).json({ message: 'Image uploaded successfully.', ...image });
  } catch (error) {
    sendUploadError(res, error, 'Image upload failed. Please try again.');
  }
});

// Replaces a product's image with a freshly uploaded file (stored on imgbb)
app.put(
  '/api/products/:id/image',
  requireAuth,
  requireRole('admin', 'manager'),
  handleImageUpload,
  async (req, res) => {
    try {
      const productId = String(req.params.id || '').trim();

      if (!OBJECT_ID_PATTERN.test(productId)) {
        return res.status(400).json({ message: 'Invalid product id' });
      }

      const product = await productCollection.findOne({
        _id: new ObjectId(productId),
      });

      if (!product) {
        return res.status(404).json({ message: 'Product not found' });
      }

      // Managers can only replace images for products in stores they manage
      if (
        normalizeRole(req.authUser.role) === 'manager' &&
        !managerManagesStore(req.authUser, product.storeId)
      ) {
        return res.status(404).json({ message: 'Product not found in your stores.' });
      }

      const image = await processImageUpload(req.file, 'product');
      const updatedAt = new Date();

      await productCollection.updateOne(
        { _id: product._id },
        { $set: { image: image.url, updatedAt } }
      );

      res.json({
        message: 'Product image updated successfully.',
        product: { ...product, image: image.url, updatedAt },
        image,
      });
    } catch (error) {
      sendUploadError(res, error, 'Failed to update product image.');
    }
  }
);

/* ---------- Store manager: stores + products ---------- */

// Every store the signed-in manager can switch between (primary store first).
app.get('/api/manager/stores', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const stores = await getManagerStores(req.authUser);
    const primary = getAssignedStore(req.authUser);

    res.json({
      stores,
      primaryStoreId: stores.some((store) => store.storeId === primary.storeId)
        ? primary.storeId
        : stores[0]?.storeId || primary.storeId,
    });
  } catch (error) {
    console.error('Manager stores error:', error);
    res.status(500).json({ message: 'Failed to load your stores' });
  }
});

// Products of the selected store (?storeId=) or of the primary store.
app.get('/api/manager/products', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const resolved = await resolveManagerStore(req.authUser, req.query.storeId);
    if (resolved.error) {
      return res
        .status(resolved.error.status)
        .json({ message: resolved.error.message });
    }

    const { store, stores } = resolved;
    const products = await productCollection
      .find({ storeId: store.storeId })
      .sort({ createdAt: 1, _id: 1 })
      .toArray();

    res.json({
      store,
      stores,
      products,
      categories: await getApprovedCategoryNames(),
      lowStockThreshold: LOW_STOCK_THRESHOLD,
    });
  } catch (error) {
    console.error('Manager products error:', error);
    res.status(500).json({ message: 'Failed to load store products' });
  }
});

// One product from any store the manager manages (used by the edit form, so a
// product opens in its own store even when another store is selected).
app.get('/api/manager/products/:id', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const productId = String(req.params.id || '').trim();
    if (!OBJECT_ID_PATTERN.test(productId)) {
      return res.status(400).json({ message: 'Invalid product id' });
    }

    const stores = await getManagerStores(req.authUser);
    const product = await productCollection.findOne({
      _id: new ObjectId(productId),
    });
    const store = product
      ? stores.find((item) => item.storeId === product.storeId)
      : null;

    if (!product || !store) {
      return res.status(404).json({ message: 'Product not found in your stores.' });
    }

    res.json({
      store,
      stores,
      products: [product],
      categories: await getApprovedCategoryNames(),
      lowStockThreshold: LOW_STOCK_THRESHOLD,
    });
  } catch (error) {
    console.error('Manager product error:', error);
    res.status(500).json({ message: 'Failed to load the product' });
  }
});

/* ---------- Store manager: categories (request → admin approval) ---------- */

app.get('/api/manager/categories', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const userId = req.authUser._id.toString();
    const categories = await categoriesCollection
      .find({ $or: [{ status: 'approved' }, { requestedByUserId: userId }] })
      .toArray();
    const usersById = await resolveCategoryUsers(categories);
    const sorted = sortCategoriesForStaff(categories);

    res.json({
      categories: sorted.map((category) => toCategoryDto(category, usersById)),
      summary: {
        approved: categories.filter(
          (category) => category.status === 'approved'
        ).length,
        pending: categories.filter(
          (category) =>
            category.status === 'pending' &&
            category.requestedByUserId === userId
        ).length,
        rejected: categories.filter(
          (category) =>
            category.status === 'rejected' &&
            category.requestedByUserId === userId
        ).length,
      },
    });
  } catch (error) {
    console.error('Manager categories error:', error);
    res.status(500).json({ message: 'Failed to load categories' });
  }
});

// A store manager asks the admin to publish a new category. The category only
// appears on the storefront and in product forms after an admin approves it.
app.post('/api/manager/categories', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const parsed = parseCategoryName(req.body?.name);
    if (parsed.error) {
      return res.status(400).json({ message: parsed.error });
    }

    const userId = req.authUser._id.toString();
    const now = new Date();
    const existing = await categoriesCollection.findOne({
      nameKey: parsed.nameKey,
    });

    if (existing) {
      if (existing.status === 'approved') {
        return res.status(409).json({
          message: `"${existing.name}" is already an approved category.`,
        });
      }

      if (existing.status === 'pending') {
        return res.status(409).json({
          message: `"${existing.name}" is already waiting for admin approval.`,
        });
      }

      // A rejected category can be requested again; it reopens as pending.
      const reopened = unwrapFindOneAndUpdate(
        await categoriesCollection.findOneAndUpdate(
          { _id: existing._id, status: 'rejected' },
          {
            $set: {
              name: parsed.name,
              status: 'pending',
              requestedByUserId: userId,
              reviewedByUserId: null,
              reviewedAt: null,
              rejectionReason: '',
              updatedAt: now,
            },
          },
          { returnDocument: 'after' }
        )
      );

      if (!reopened) {
        return res.status(409).json({
          message:
            'This category request was just updated. Please refresh and try again.',
        });
      }

      const usersById = await resolveCategoryUsers([reopened]);

      return res.status(200).json({
        message: `Category "${reopened.name}" was resubmitted for admin approval.`,
        category: toCategoryDto(reopened, usersById),
      });
    }

    const category = {
      name: parsed.name,
      nameKey: parsed.nameKey,
      slug: await makeCategorySlug(parsed.name),
      status: 'pending',
      requestedByUserId: userId,
      reviewedByUserId: null,
      reviewedAt: null,
      rejectionReason: '',
      createdAt: now,
      updatedAt: now,
    };

    try {
      const result = await categoriesCollection.insertOne(category);
      category._id = result.insertedId;
    } catch (error) {
      if (error?.code === 11000) {
        return res.status(409).json({
          message: `"${parsed.name}" is already waiting for admin approval.`,
        });
      }
      throw error;
    }

    const usersById = await resolveCategoryUsers([category]);

    res.status(201).json({
      message: `Category "${category.name}" was sent to the admin for approval.`,
      category: toCategoryDto(category, usersById),
    });
  } catch (error) {
    console.error('Request category error:', error);
    res
      .status(500)
      .json({ message: 'Failed to submit the category request. Please try again.' });
  }
});

// Adds a product to one of the signed-in manager's stores. The store comes from
// body.storeId and must be assigned to the manager (their primary store is the
// default when no store is sent).
app.post('/api/products', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const body = req.body || {};
    const resolved = await resolveManagerStore(req.authUser, body.storeId);
    if (resolved.error) {
      return res
        .status(resolved.error.status)
        .json({ message: resolved.error.message });
    }

    const { store } = resolved;
    if (!store.active) {
      return res.status(400).json({
        message:
          'That store is inactive. Choose another store or ask an admin to activate it.',
      });
    }

    const parsed = parseProductPayload(body, await getApprovedCategoryNames());
    if (parsed.error) {
      return res.status(400).json({ message: parsed.error });
    }

    const now = new Date();
    const product = {
      ...parsed.values,
      storeId: store.storeId,
      storeName: store.storeName,
      rating: 0,
      reviewCount: 0,
      isFeatured: false,
      createdAt: now,
      updatedAt: now,
    };
    const result = await productCollection.insertOne(product);
    const savedProduct = { _id: result.insertedId, ...product };

    await logManualStockAdjustment({
      product: savedProduct,
      previousStock: 0,
      newStock: savedProduct.stock,
      actorId: req.authUser._id.toString(),
      actorRole: 'manager',
      note: 'Initial stock set when the product was added',
    }).catch((error) => console.error('Stock adjustment log error:', error));

    res.status(201).json({
      message: 'Product added successfully.',
      product: savedProduct,
    });
  } catch (error) {
    console.error('Add product error:', error);
    res.status(500).json({ message: 'Failed to add product. Please try again.' });
  }
});

// Updates a product, but only when it belongs to one of the manager's stores
app.put('/api/products/:id', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const body = req.body || {};
    const productId = String(req.params.id || '').trim();
    if (!OBJECT_ID_PATTERN.test(productId)) {
      return res.status(400).json({ message: 'Invalid product id' });
    }

    const existing = await productCollection.findOne({
      _id: new ObjectId(productId),
    });

    if (!existing || !managerManagesStore(req.authUser, existing.storeId)) {
      return res.status(404).json({ message: 'Product not found in your stores.' });
    }

    const parsed = parseProductPayload(body, await getApprovedCategoryNames());
    if (parsed.error) {
      return res.status(400).json({ message: parsed.error });
    }

    const updatedAt = new Date();
    const updates = { ...parsed.values, updatedAt };

    await productCollection.updateOne({ _id: existing._id }, { $set: updates });

    await logManualStockAdjustment({
      product: { ...existing, ...updates },
      previousStock: toStockNumber(existing.stock),
      newStock: updates.stock,
      actorId: req.authUser._id.toString(),
      actorRole: 'manager',
      note: 'Stock updated from the manager product form',
    }).catch((error) => console.error('Stock adjustment log error:', error));

    res.json({
      message: 'Product updated successfully.',
      product: { ...existing, ...updates },
    });
  } catch (error) {
    console.error('Update product error:', error);
    res
      .status(500)
      .json({ message: 'Failed to update product. Please try again.' });
  }
});

// Deletes a product from one of the manager's stores. Past orders keep item snapshots.
app.delete('/api/products/:id', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const productId = String(req.params.id || '').trim();
    if (!OBJECT_ID_PATTERN.test(productId)) {
      return res.status(400).json({ message: 'Invalid product id' });
    }

    const existing = await productCollection.findOne({
      _id: new ObjectId(productId),
    });

    if (!existing || !managerManagesStore(req.authUser, existing.storeId)) {
      return res.status(404).json({ message: 'Product not found in your stores.' });
    }

    await productCollection.deleteOne({ _id: existing._id });

    res.json({
      message: `"${existing.name}" was deleted from your store.`,
      productId,
    });
  } catch (error) {
    console.error('Delete product error:', error);
    res
      .status(500)
      .json({ message: 'Failed to delete product. Please try again.' });
  }
});

/* ---------- Store manager: overview + orders ---------- */

app.get('/api/manager/overview', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const resolved = await resolveManagerStore(req.authUser, req.query.storeId);
    if (resolved.error) {
      return res
        .status(resolved.error.status)
        .json({ message: resolved.error.message });
    }

    const { store, stores } = resolved;
    const now = new Date();

    // Store product + order statistics, weekly sales and recent orders are
    // all produced by MongoDB aggregation pipelines.
    const [productStatsRows, orderOverviewRows] = await Promise.all([
      productCollection
        .aggregate([
          { $match: { storeId: store.storeId } },
          {
            $group: {
              _id: null,
              totalProducts: { $sum: 1 },
              available: {
                $sum: { $cond: [{ $gt: [productStockExpr, 0] }, 1, 0] },
              },
              lowStock: {
                $sum: {
                  $cond: [
                    {
                      $and: [
                        { $gt: [productStockExpr, 0] },
                        { $lte: [productStockExpr, LOW_STOCK_THRESHOLD] },
                      ],
                    },
                    1,
                    0,
                  ],
                },
              },
              outOfStock: {
                $sum: { $cond: [{ $lte: [productStockExpr, 0] }, 1, 0] },
              },
            },
          },
        ])
        .toArray(),
      ordersCollection
        .aggregate([
          { $match: storeOrderFilter(store.storeId) },
          {
            $facet: {
              stats: [
                {
                  $group: {
                    _id: null,
                    totalOrders: { $sum: 1 },
                    pendingOrders: {
                      $sum: { $cond: [{ $eq: ['$status', 'Pending'] }, 1, 0] },
                    },
                    completedOrders: {
                      $sum: { $cond: [{ $eq: ['$status', 'Delivered'] }, 1, 0] },
                    },
                    totalSales: {
                      $sum: {
                        $cond: [
                          { $ne: ['$status', 'Cancelled'] },
                          orderAmountExpr,
                          0,
                        ],
                      },
                    },
                  },
                },
              ],
              weeklySales: weeklySalesPipeline(now),
              recentOrders: [{ $sort: { createdAt: -1 } }, { $limit: 5 }],
            },
          },
        ])
        .toArray(),
    ]);

    const productStats = productStatsRows[0] || {};
    const orderOverview = orderOverviewRows[0] || {};
    const orderStats = orderOverview.stats?.[0] || {};

    const stats = {
      totalProducts: productStats.totalProducts || 0,
      available: productStats.available || 0,
      lowStock: productStats.lowStock || 0,
      outOfStock: productStats.outOfStock || 0,
      totalOrders: orderStats.totalOrders || 0,
      pendingOrders: orderStats.pendingOrders || 0,
      completedOrders: orderStats.completedOrders || 0,
      totalSales: roundMoney(orderStats.totalSales || 0),
    };

    res.json({
      store,
      stores,
      stats,
      weeklySales: buildWeeklySales(orderOverview.weeklySales, now),
      recentOrders: orderOverview.recentOrders || [],
      lowStockThreshold: LOW_STOCK_THRESHOLD,
    });
  } catch (error) {
    console.error('Manager overview error:', error);
    res.status(500).json({ message: 'Failed to load store overview' });
  }
});

app.get('/api/manager/orders', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const resolved = await resolveManagerStore(req.authUser, req.query.storeId);
    if (resolved.error) {
      return res
        .status(resolved.error.status)
        .json({ message: resolved.error.message });
    }

    const { store, stores } = resolved;
    const orders = await ordersCollection
      .find(storeOrderFilter(store.storeId))
      .sort({ createdAt: -1 })
      .toArray();

    res.json({ store, stores, orders, statuses: MANAGER_ORDER_STATUSES });
  } catch (error) {
    console.error('Manager orders error:', error);
    res.status(500).json({ message: 'Failed to load store orders' });
  }
});

// Updates the fulfilment status of an order that belongs to the manager's store.
// Active orders can move between Pending, Confirmed, Processing, Ready for
// Delivery and Out for Delivery, or be marked Delivered / Cancelled. Delivered
// and Cancelled orders stay locked.
app.patch('/api/manager/orders/:id/status', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const body = req.body || {};
    const orderId = String(req.params.id || '').trim();
    if (!OBJECT_ID_PATTERN.test(orderId)) {
      return res.status(400).json({ message: 'Invalid order id' });
    }

    const nextStatus = String(body.status || '').trim();
    if (!MANAGER_ORDER_STATUSES.includes(nextStatus)) {
      return res.status(400).json({
        message: `Choose a valid order status: ${MANAGER_ORDER_STATUSES.join(', ')}.`,
      });
    }

    // The order can be updated when it contains items from any store the
    // manager manages (an order with items from several stores appears for each
    // of those stores).
    const assignedStoreIds = getAssignedStoreIds(req.authUser);
    const order = await ordersCollection.findOne({
      _id: new ObjectId(orderId),
    });

    if (
      !order ||
      !assignedStoreIds.some((storeId) => orderBelongsToStore(order, storeId))
    ) {
      return res.status(404).json({ message: 'Order not found for your stores.' });
    }

    const currentStatus = String(order.status || 'Pending');
    const allowedNext = MANAGER_STATUS_TRANSITIONS[currentStatus] || [];
    const orderLabel = order.orderNumber
      ? `Order ${order.orderNumber}`
      : 'This order';

    if (currentStatus === nextStatus) {
      return res.status(400).json({
        message: `${orderLabel} is already ${currentStatus.toLowerCase()}.`,
      });
    }

    if (!allowedNext.includes(nextStatus)) {
      return res.status(400).json({
        message:
          currentStatus === 'Delivered' || currentStatus === 'Cancelled'
            ? `${orderLabel} is already ${currentStatus.toLowerCase()} and can no longer be updated.`
            : `${orderLabel} cannot be changed from ${currentStatus} to ${nextStatus}.`,
      });
    }

    // Online payments must be paid before fulfilment starts. An unpaid
    // SSLCommerz order can only stay Pending or be Cancelled - a manager can
    // never move it to Confirmed / Processing / Delivered without a validated
    // payment, so the payment step cannot be bypassed from the dashboard.
    const isOnlinePayment =
      String(order.paymentMethod || '').trim() === 'SSLCommerz';
    const isPaidOnline = isOnlinePayment && order.paymentStatus === 'Paid';

    if (isOnlinePayment && !isPaidOnline && nextStatus !== 'Cancelled') {
      return res.status(400).json({
        message: `${orderLabel} hasn't been paid yet. Only paid SSLCommerz orders can be moved to ${nextStatus}.`,
      });
    }

    const now = new Date();
    const updates = { status: nextStatus, updatedAt: now };

    if (nextStatus === 'Delivered') {
      updates.deliveredAt = now;
      updates.cancelledAt = null;
      updates.cancelReason = null;
    } else if (nextStatus === 'Cancelled') {
      updates.cancelledAt = now;
      updates.cancelReason = 'Cancelled by store manager';

      if (isOnlinePayment && !isPaidOnline) {
        // Unpaid online order: record the payment as cancelled as well so the
        // order and its transaction row stay consistent. If the shopper really
        // did pay, the validated success callback can still upgrade it to Paid.
        updates.paymentStatus = 'Unpaid';
        updates.paymentOutcome = 'cancel';
      }
    }

    const updateFilter = {
      _id: order._id,
      status: order.status,
    };

    if (isOnlinePayment && !isPaidOnline && nextStatus === 'Cancelled') {
      // Never cancel an order that was paid in the meantime
      updateFilter.paymentStatus = { $ne: 'Paid' };
    }

    const updatedOrder = unwrapFindOneAndUpdate(
      await ordersCollection.findOneAndUpdate(
        updateFilter,
        { $set: updates },
        { returnDocument: 'after' }
      )
    );

    if (!updatedOrder) {
      return res.status(409).json({
        message: 'This order was just updated somewhere else. Please refresh and try again.',
      });
    }

    if (
      isOnlinePayment &&
      !isPaidOnline &&
      nextStatus === 'Cancelled' &&
      order.transactionId
    ) {
      await transactionsCollection.updateOne(
        { transactionId: order.transactionId, orderId },
        {
          $set: {
            paymentStatus: 'Unpaid',
            paymentOutcome: 'cancel',
            updatedAt: now,
          },
        }
      );
    }

    // Cancelling gives back any stock deducted for the order and releases a
    // counted coupon. Both steps are idempotent, so paid and COD orders are
    // reconciled the same way while unpaid online orders have nothing to undo.
    let orderForResponse = updatedOrder;

    if (nextStatus === 'Cancelled') {
      try {
        const reconciliation = await restoreOrderStockAndCoupon(updatedOrder, {
          actorId: req.authUser._id.toString(),
          actorRole: 'manager',
          note: 'Stock restored because the store manager cancelled the order',
        });

        if (reconciliation.stockRestored || reconciliation.couponReleased) {
          orderForResponse =
            (await ordersCollection.findOne({ _id: updatedOrder._id })) ||
            updatedOrder;
        }
      } catch (error) {
        console.error('Order cancellation reconciliation error:', error);
      }
    }

    res.json({
      message: `${orderLabel} marked as ${nextStatus.toLowerCase()}.`,
      order: orderForResponse,
    });
  } catch (error) {
    console.error('Update order status error:', error);
    res
      .status(500)
      .json({ message: 'Failed to update order status. Please try again.' });
  }
});

/* ---------- Shopper cart & wishlist (stored in MongoDB per account) ---------- */

const parseProductId = (value) => {
  const id = String(value || '').trim();
  return OBJECT_ID_PATTERN.test(id) ? id : '';
};

// Cart rows only store { productId, quantity }. Product name, price, stock and
// store details are always read live from the products collection so the cart
// can never show stale prices or stock.
const buildCartPayload = async (userId) => {
  const cart = await cartsCollection.findOne({ userId });
  const storedItems = Array.isArray(cart?.items) ? cart.items : [];
  const productIds = [
    ...new Set(storedItems.map((item) => parseProductId(item?.productId)).filter(Boolean)),
  ];

  if (productIds.length === 0) {
    return { items: [] };
  }

  const products = await productCollection
    .find({ _id: { $in: productIds.map((id) => new ObjectId(id)) } })
    .toArray();
  const productsById = new Map(
    products.map((product) => [product._id.toString(), product])
  );

  const items = [];

  for (const stored of storedItems) {
    const productId = parseProductId(stored?.productId);
    const product = productsById.get(productId);

    // Deleted products simply drop out of the cart
    if (!product) continue;

    const stock = Number(product.stock) || 0;
    const requested = Math.max(
      1,
      Math.floor(Number(stored?.quantity) || 1)
    );
    const quantity =
      stock > 0
        ? Math.min(requested, stock, MAX_CART_QUANTITY)
        : 1;

    items.push({
      _id: productId,
      name: product.name || '',
      storeName: product.storeName || 'GreenBasket Store',
      category: product.category || '',
      unit: product.unit || 'each',
      image: product.image || '',
      price: roundMoney(getFinalPrice(product)),
      stock,
      quantity,
    });
  }

  return { items };
};

const buildWishlistPayload = async (userId) => {
  const wishlist = await wishlistsCollection.findOne({ userId });
  const productIds = [
    ...new Set(
      (Array.isArray(wishlist?.productIds) ? wishlist.productIds : [])
        .map((id) => parseProductId(id))
        .filter(Boolean)
    ),
  ];

  return { productIds };
};

app.get('/api/cart', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser._id.toString();
    res.json(await buildCartPayload(userId));
  } catch (error) {
    console.error('Cart load error:', error);
    res.status(500).json({ message: 'Failed to load your cart. Please try again.' });
  }
});

app.post('/api/cart/items', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser._id.toString();
    const productId = parseProductId(req.body?.productId);

    if (!productId) {
      return res.status(400).json({ message: 'Invalid product id.' });
    }

    const product = await productCollection.findOne({
      _id: new ObjectId(productId),
    });

    if (!product) {
      return res
        .status(404)
        .json({ message: 'This product is no longer available.' });
    }

    if ((Number(product.stock) || 0) <= 0) {
      return res.status(400).json({ message: `${product.name} is out of stock.` });
    }

    const now = new Date();
    const cart = await cartsCollection.findOne({ userId });
    const alreadyInCart = Array.isArray(cart?.items)
      ? cart.items.some((item) => String(item.productId) === productId)
      : false;

    // A product is added once; its quantity is changed from the cart page.
    if (!alreadyInCart) {
      await cartsCollection.updateOne(
        { userId },
        {
          $push: { items: { productId, quantity: 1 } },
          $set: { updatedAt: now },
          $setOnInsert: { createdAt: now },
        },
        { upsert: true }
      );
    }

    const payload = await buildCartPayload(userId);
    res.status(201).json({
      message: `${product.name} added to cart.`,
      ...payload,
    });
  } catch (error) {
    console.error('Cart add error:', error);
    res.status(500).json({ message: 'Failed to add this item to your cart.' });
  }
});

app.patch('/api/cart/items/:productId', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser._id.toString();
    const productId = parseProductId(req.params.productId);

    if (!productId) {
      return res.status(400).json({ message: 'Invalid product id.' });
    }

    const requested = Number(req.body?.quantity);

    if (
      !Number.isInteger(requested) ||
      requested < 1 ||
      requested > MAX_CART_QUANTITY
    ) {
      return res.status(400).json({
        message: `Quantity must be a whole number between 1 and ${MAX_CART_QUANTITY}.`,
      });
    }

    const product = await productCollection.findOne({
      _id: new ObjectId(productId),
    });

    if (!product) {
      return res
        .status(404)
        .json({ message: 'This product is no longer available.' });
    }

    const stock = Number(product.stock) || 0;

    if (stock <= 0) {
      return res.status(400).json({ message: `${product.name} is out of stock.` });
    }

    const quantity = Math.min(requested, stock);
    const result = await cartsCollection.updateOne(
      { userId, 'items.productId': productId },
      {
        $set: {
          'items.$.quantity': quantity,
          updatedAt: new Date(),
        },
      }
    );

    if (result.matchedCount === 0) {
      return res
        .status(404)
        .json({ message: 'This item is no longer in your cart.' });
    }

    const payload = await buildCartPayload(userId);
    res.json({ message: `${product.name} quantity updated.`, ...payload });
  } catch (error) {
    console.error('Cart quantity update error:', error);
    res
      .status(500)
      .json({ message: 'Failed to update this item in your cart.' });
  }
});

app.delete('/api/cart/items/:productId', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser._id.toString();
    const productId = parseProductId(req.params.productId);

    if (!productId) {
      return res.status(400).json({ message: 'Invalid product id.' });
    }

    await cartsCollection.updateOne(
      { userId },
      {
        $pull: { items: { productId } },
        $set: { updatedAt: new Date() },
      }
    );

    const payload = await buildCartPayload(userId);
    res.json({ message: 'Item removed from cart.', ...payload });
  } catch (error) {
    console.error('Cart item removal error:', error);
    res.status(500).json({ message: 'Failed to remove this item from your cart.' });
  }
});

app.delete('/api/cart', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser._id.toString();

    await cartsCollection.updateOne(
      { userId },
      { $set: { items: [], updatedAt: new Date() } }
    );

    res.json({ message: 'Cart cleared.', items: [] });
  } catch (error) {
    console.error('Cart clear error:', error);
    res.status(500).json({ message: 'Failed to clear your cart.' });
  }
});

app.get('/api/wishlist', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser._id.toString();
    res.json(await buildWishlistPayload(userId));
  } catch (error) {
    console.error('Wishlist load error:', error);
    res.status(500).json({ message: 'Failed to load your wishlist. Please try again.' });
  }
});

app.post('/api/wishlist/items', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser._id.toString();
    const productId = parseProductId(req.body?.productId);

    if (!productId) {
      return res.status(400).json({ message: 'Invalid product id.' });
    }

    const product = await productCollection.findOne({
      _id: new ObjectId(productId),
    });

    if (!product) {
      return res
        .status(404)
        .json({ message: 'This product is no longer available.' });
    }

    const now = new Date();

    await wishlistsCollection.updateOne(
      { userId },
      {
        $addToSet: { productIds: productId },
        $set: { updatedAt: now },
        $setOnInsert: { createdAt: now },
      },
      { upsert: true }
    );

    const payload = await buildWishlistPayload(userId);
    res.status(201).json({
      message: `${product.name} added to wishlist.`,
      ...payload,
    });
  } catch (error) {
    console.error('Wishlist add error:', error);
    res.status(500).json({ message: 'Failed to add this item to your wishlist.' });
  }
});

app.delete('/api/wishlist/items/:productId', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser._id.toString();
    const productId = parseProductId(req.params.productId);

    if (!productId) {
      return res.status(400).json({ message: 'Invalid product id.' });
    }

    await wishlistsCollection.updateOne(
      { userId },
      {
        $pull: { productIds: productId },
        $set: { updatedAt: new Date() },
      }
    );

    const payload = await buildWishlistPayload(userId);
    res.json({ message: 'Item removed from wishlist.', ...payload });
  } catch (error) {
    console.error('Wishlist removal error:', error);
    res.status(500).json({ message: 'Failed to remove this item from your wishlist.' });
  }
});

/* ---------- Customer overview ---------- */

// Customer dashboard overview (dynamic stats + recent orders via aggregation)
app.get('/api/customers/overview', requireAuth, requireRole('customer'), async (req, res) => {
  try {
    const userId = req.authUser._id.toString();
    const match = { userId };

    const [statsResult, recentOrders] = await Promise.all([
      ordersCollection.aggregate([
        { $match: match },
        {
          $group: {
            _id: null,
            totalOrders: { $sum: 1 },
            pending: {
              $sum: { $cond: [{ $eq: ['$status', 'Pending'] }, 1, 0] },
            },
            completed: {
              $sum: { $cond: [{ $eq: ['$status', 'Delivered'] }, 1, 0] },
            },
            cancelled: {
              $sum: { $cond: [{ $eq: ['$status', 'Cancelled'] }, 1, 0] },
            },
            totalSpent: {
              $sum: {
                $cond: [
                  { $eq: ['$status', 'Delivered'] },
                  { $ifNull: ['$totalAmount', 0] },
                  0,
                ],
              },
            },
            activeOrders: {
              $sum: {
                $cond: [
                  {
                    $in: [
                      '$status',
                      [
                        'Pending',
                        'Confirmed',
                        'Processing',
                        'Ready for Delivery',
                        'Out for Delivery',
                      ],
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
          },
        },
      ]).toArray(),
      ordersCollection.find(match).sort({ createdAt: -1 }).limit(5).toArray(),
    ]);

    const stats = statsResult[0] || {};

    res.json({
      stats: {
        totalOrders: stats.totalOrders || 0,
        pending: stats.pending || 0,
        completed: stats.completed || 0,
        cancelled: stats.cancelled || 0,
        totalSpent: stats.totalSpent || 0,
        activeOrders: stats.activeOrders || 0,
      },
      recentOrders,
    });
  } catch (error) {
    console.error('Customer overview error:', error);
    res.status(500).json({ message: 'Failed to load customer overview' });
  }
});

/* ---------- Customer profile ---------- */

app.get('/api/customers/profile', requireAuth, async (req, res) => {
  try {
    res.json({ profile: toProfile(req.authUser) });
  } catch (error) {
    console.error('Customer profile error:', error);
    res.status(500).json({ message: 'Failed to load customer profile' });
  }
});

app.put('/api/customers/profile', requireAuth, async (req, res) => {
  try {
    const body = req.body || {};
    const user = req.authUser;

    const name = String(body.name ?? '').trim();
    const phone = String(body.phone ?? '').trim();
    const address = String(body.address ?? '').trim();

    if (name.length < 2 || name.length > 80) {
      return res
        .status(400)
        .json({ message: 'Full name must be between 2 and 80 characters.' });
    }

    if (phone && !PHONE_PATTERN.test(phone)) {
      return res.status(400).json({
        message: 'Enter a valid phone number (7–20 digits, e.g. +1 555 234 5678).',
      });
    }

    if (address && (address.length < 5 || address.length > 300)) {
      return res
        .status(400)
        .json({ message: 'Address must be between 5 and 300 characters.' });
    }

    // Email is intentionally not editable here; it is the sign-in identity.
    const updates = {
      name,
      phone,
      address,
      updatedAt: new Date(),
    };

    // The picture is optional: the page uploads the file first and sends the hosted URL.
    // Sending an empty string removes the current picture.
    if (body.image !== undefined) {
      if (typeof body.image !== 'string') {
        return res.status(400).json({ message: 'Invalid profile picture.' });
      }

      const image = body.image.trim();

      if (image && (!IMAGE_URL_PATTERN.test(image) || image.length > 500)) {
        return res
          .status(400)
          .json({ message: 'Profile picture must be a valid http(s) image URL.' });
      }

      updates.image = image;
    }

    await userCollection.updateOne({ _id: user._id }, { $set: updates });

    res.json({
      message: 'Profile updated successfully',
      profile: toProfile({ ...user, ...updates }),
    });
  } catch (error) {
    console.error('Update customer profile error:', error);
    res.status(500).json({ message: 'Failed to update customer profile' });
  }
});

/* ---------- Customer orders ---------- */

app.get('/api/customers/orders', requireAuth, requireRole('customer'), async (req, res) => {
  try {
    const userId = req.authUser._id.toString();

    const orders = await ordersCollection
      .find({ userId })
      .sort({ createdAt: -1 })
      .toArray();

    res.json({ orders });
  } catch (error) {
    console.error('Customer orders error:', error);
    res.status(500).json({ message: 'Failed to load orders' });
  }
});

app.get('/api/customers/orders/:id', requireAuth, requireRole('customer'), async (req, res) => {
  try {
    const userId = req.authUser._id.toString();
    const orderId = String(req.params.id || '').trim();

    if (!OBJECT_ID_PATTERN.test(orderId)) {
      return res.status(400).json({ message: 'Invalid order id' });
    }

    const order = await ordersCollection.findOne({
      _id: new ObjectId(orderId),
      userId,
    });

    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    res.json({ order });
  } catch (error) {
    console.error('Customer order detail error:', error);
    res.status(500).json({ message: 'Failed to load order' });
  }
});

// Customers may only cancel orders that are still Pending
app.patch('/api/customers/orders/:id/cancel', requireAuth, requireRole('customer'), async (req, res) => {
  try {
    const userId = req.authUser._id.toString();
    const orderId = String(req.params.id || '').trim();

    if (!OBJECT_ID_PATTERN.test(orderId)) {
      return res.status(400).json({ message: 'Invalid order id' });
    }

    const order = await ordersCollection.findOne({
      _id: new ObjectId(orderId),
      userId,
    });

    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }

    if (order.status !== 'Pending') {
      return res.status(400).json({
        message: `Only pending orders can be cancelled. This order is already ${String(order.status || 'processed').toLowerCase()}.`,
      });
    }

    // Online payments: check the real gateway state first. If the shopper has
    // already paid, the order is confirmed and can no longer be cancelled.
    const isOnlinePayment =
      String(order.paymentMethod || '').trim() === 'SSLCommerz';
    let cancelPendingOnline = false;

    if (isOnlinePayment && order.paymentOutcome !== 'success') {
      const sync = await syncSslCommerzPayment(order, {
        source: 'cancel-check',
      });

      if (sync.outcome === 'success') {
        return res.status(409).json({
          message:
            'Payment has already been received for this order, so it is confirmed and can no longer be cancelled.',
        });
      }

      const latest = await ordersCollection.findOne({
        _id: order._id,
        userId,
      });

      if (!latest || latest.status !== 'Pending') {
        return res.status(409).json({
          message: `Only pending orders can be cancelled. This order is already ${String(latest?.status || 'processed').toLowerCase()}.`,
        });
      }

      if (
        latest.paymentStatus === 'Paid' ||
        latest.paymentOutcome === 'success'
      ) {
        return res.status(409).json({
          message:
            'Payment has already been received for this order, so it is confirmed and can no longer be cancelled.',
        });
      }

      cancelPendingOnline = latest.paymentOutcome === 'pending';
    }

    const now = new Date();
    const cancelFilter = { _id: order._id, userId, status: 'Pending' };
    const cancelUpdates = {
      status: 'Cancelled',
      cancelledAt: now,
      cancelReason: 'Cancelled by customer',
      updatedAt: now,
    };

    if (cancelPendingOnline) {
      // Unpaid online order: mark the payment as cancelled too so the order
      // and transaction record stay consistent. If the shopper really did pay,
      // a later validated payment can still upgrade the order to Paid/Confirmed.
      cancelFilter.paymentOutcome = 'pending';
      cancelUpdates.paymentStatus = 'Unpaid';
      cancelUpdates.paymentOutcome = 'cancel';
    }

    const cancelResult = await ordersCollection.updateOne(
      cancelFilter,
      { $set: cancelUpdates }
    );

    if (!cancelResult.modifiedCount) {
      return res.status(409).json({
        message:
          'This order was just updated somewhere else. Please refresh and try again.',
      });
    }

    if (cancelPendingOnline && order.transactionId) {
      await transactionsCollection.updateOne(
        { transactionId: order.transactionId, orderId },
        {
          $set: {
            paymentStatus: 'Unpaid',
            paymentOutcome: 'cancel',
            updatedAt: now,
          },
        }
      );
    }

    // COD orders already reserved stock and possibly counted a coupon, so a
    // customer cancellation puts the stock back and releases the coupon once.
    try {
      await restoreOrderStockAndCoupon(order, {
        actorId: userId,
        actorRole: 'customer',
        note: 'Stock restored because the customer cancelled the order',
      });
    } catch (error) {
      console.error('Order cancellation reconciliation error:', error);
    }

    const updatedOrder = await ordersCollection.findOne({ _id: order._id });

    res.json({
      message: 'Order cancelled successfully',
      order: updatedOrder,
    });
  } catch (error) {
    console.error('Cancel customer order error:', error);
    res.status(500).json({ message: 'Failed to cancel order' });
  }
});

/* ---------- Admin (other staff) dashboard ---------- */

app.get('/api/admin/overview', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const now = new Date();

    // Every dashboard statistic comes from MongoDB aggregation pipelines:
    // platform order stats + weekly/monthly charts, catalog counts, user role
    // counts, active coupons and per-store order/product performance.
    const [
      orderOverviewRows,
      productCountRows,
      roleRows,
      couponSummaryRows,
      orderStoreRows,
      storeRequestDocs,
      catalog,
    ] = await Promise.all([
      ordersCollection
        .aggregate([
          {
            $facet: {
              stats: [
                {
                  $group: {
                    _id: null,
                    totalOrders: { $sum: 1 },
                    pendingOrders: {
                      $sum: { $cond: [{ $eq: ['$status', 'Pending'] }, 1, 0] },
                    },
                    deliveredOrders: {
                      $sum: { $cond: [{ $eq: ['$status', 'Delivered'] }, 1, 0] },
                    },
                    totalRevenue: {
                      $sum: {
                        $cond: [
                          { $ne: ['$status', 'Cancelled'] },
                          orderAmountExpr,
                          0,
                        ],
                      },
                    },
                  },
                },
              ],
              weeklySales: weeklySalesPipeline(now),
              monthlyRevenue: monthlyRevenuePipeline(now),
              recentOrders: [{ $sort: { createdAt: -1 } }, { $limit: 5 }],
            },
          },
        ])
        .toArray(),
      productCollection
        .aggregate([
          { $group: { _id: '$storeId', productCount: { $sum: 1 } } },
        ])
        .toArray(),
      userCollection
        .aggregate([
          { $group: { _id: normalizedRoleExpr, count: { $sum: 1 } } },
        ])
        .toArray(),
      couponsCollection
        .aggregate([
          {
            $group: {
              _id: null,
              activeCoupons: { $sum: { $cond: ['$active', 1, 0] } },
            },
          },
        ])
        .toArray(),
      ordersCollection
        .aggregate([
          {
            $project: {
              // An order belongs to every store in storeId + storeIds (deduped)
              storeRefs: {
                $setUnion: [
                  {
                    $cond: [
                      { $ne: [{ $ifNull: ['$storeId', ''] }, ''] },
                      ['$storeId'],
                      [],
                    ],
                  },
                  { $cond: [{ $isArray: '$storeIds' }, '$storeIds', []] },
                ],
              },
              status: 1,
              totalAmount: 1,
            },
          },
          { $unwind: '$storeRefs' },
          {
            $group: {
              _id: '$storeRefs',
              orderCount: { $sum: 1 },
              revenue: {
                $sum: {
                  $cond: [
                    { $ne: ['$status', 'Cancelled'] },
                    orderAmountExpr,
                    0,
                  ],
                },
              },
            },
          },
        ])
        .toArray(),
      storeRequestsCollection
        .find({})
        .sort({ createdAt: -1, _id: -1 })
        .toArray(),
      getStoreCatalog(),
    ]);

    const orderOverview = orderOverviewRows[0] || {};
    const orderStats = orderOverview.stats?.[0] || {};
    const productCountByStore = new Map(
      productCountRows.map((row) => [row._id, Number(row.productCount) || 0])
    );
    const totalProducts = productCountRows.reduce(
      (sum, row) => sum + (Number(row.productCount) || 0),
      0
    );
    const roleCounts = new Map(roleRows.map((row) => [row._id, row.count]));
    const orderStatsByStore = new Map(
      orderStoreRows.map((row) => [row._id, row])
    );
    const activeCoupons = couponSummaryRows[0]?.activeCoupons || 0;
    const storeRequestSummary = buildStoreRequestSummary(storeRequestDocs);

    const stats = {
      totalRevenue: roundMoney(orderStats.totalRevenue || 0),
      totalOrders: orderStats.totalOrders || 0,
      pendingOrders: orderStats.pendingOrders || 0,
      deliveredOrders: orderStats.deliveredOrders || 0,
      completedOrders: orderStats.deliveredOrders || 0,
      totalProducts,
      totalStores: catalog.length,
      totalManagers: roleCounts.get('manager') || 0,
      totalCustomers: roleCounts.get('customer') || 0,
      activeCoupons,
      totalStoreRequests: storeRequestSummary.total,
      openStoreRequests: storeRequestSummary.open,
    };

    const stores = catalog
      .map((store) => {
        const orderRow = orderStatsByStore.get(store.storeId);

        return {
          ...store,
          productCount: productCountByStore.get(store.storeId) || 0,
          orderCount: Number(orderRow?.orderCount) || 0,
          revenue: roundMoney(orderRow?.revenue || 0),
        };
      })
      .sort(
        (a, b) =>
          b.revenue - a.revenue ||
          b.orderCount - a.orderCount ||
          a.storeName.localeCompare(b.storeName)
      );

    res.json({
      stats,
      weeklySales: buildWeeklySales(orderOverview.weeklySales, now),
      monthlyRevenue: buildMonthlyRevenue(orderOverview.monthlyRevenue, now),
      stores,
      recentOrders: orderOverview.recentOrders || [],
      storeRequests: {
        summary: storeRequestSummary,
        recent: sortStoreRequestsForStaff(storeRequestDocs)
          .slice(0, 5)
          .map(toStoreRequestDto),
      },
    });
  } catch (error) {
    console.error('Admin overview error:', error);
    res.status(500).json({ message: 'Failed to load admin overview' });
  }
});

app.get('/api/admin/managers', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const [users, products, orders, catalog] = await Promise.all([
      userCollection.find({}).toArray(),
      productCollection.find({}).toArray(),
      ordersCollection.find({}).toArray(),
      getStoreCatalog(),
    ]);

    const storeMap = new Map(catalog.map((store) => [store.storeId, store]));
    const managers = users
      .filter((user) => normalizeRole(user.role) === 'manager')
      .map((user) => {
        const store = getAssignedStore(user);
        if (!storeMap.has(store.storeId)) {
          storeMap.set(store.storeId, {
            storeId: store.storeId,
            storeName: store.storeName,
            active: true,
          });
        }
        const assignedStores = getAssignedStoreIds(user).map(
          (storeId) =>
            storeMap.get(storeId) || {
              storeId,
              storeName: storeId === store.storeId ? store.storeName : storeId,
              active: true,
            }
        );
        return buildManagerSummary(
          user,
          store,
          products,
          orders,
          assignedStores
        );
      })
      .sort((a, b) => a.name.localeCompare(b.name));

    res.json({
      managers,
      stores: [...storeMap.values()].sort((a, b) =>
        a.storeName.localeCompare(b.storeName)
      ),
    });
  } catch (error) {
    console.error('Admin managers error:', error);
    res.status(500).json({ message: 'Failed to load store managers' });
  }
});

app.patch('/api/admin/managers/:id/store', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const body = req.body || {};
    const managerId = String(req.params.id || '').trim();
    if (!OBJECT_ID_PATTERN.test(managerId)) {
      return res.status(400).json({ message: 'Invalid manager id' });
    }

    const manager = await findUserById(managerId);

    if (!manager) {
      return res.status(404).json({ message: 'Manager not found.' });
    }

    if (normalizeRole(manager.role) !== 'manager') {
      return res.status(400).json({ message: 'This account is not a store manager.' });
    }

    // Admins can assign one or several stores. storeIds is the full list (the
    // first one becomes the manager's primary store); storeId stays supported
    // for older clients that only send a single store.
    const rawStoreIds = Array.isArray(body.storeIds)
      ? body.storeIds
      : body.storeId !== undefined
        ? [body.storeId]
        : [];
    const requestedStoreIds = [];

    for (const value of rawStoreIds) {
      const storeId = String(value || '').trim();
      if (storeId && !requestedStoreIds.includes(storeId)) {
        requestedStoreIds.push(storeId);
      }
    }

    if (requestedStoreIds.length === 0) {
      return res.status(400).json({
        message: 'Choose at least one store for this manager.',
      });
    }

    const catalog = await getStoreCatalog();
    const storeMap = new Map(catalog.map((item) => [item.storeId, item]));
    const currentStoreIds = getAssignedStoreIds(manager);
    const selectedStores = [];

    for (const storeId of requestedStoreIds) {
      const store = storeMap.get(storeId);

      if (!store) {
        return res.status(400).json({ message: 'Please choose a valid store.' });
      }

      // Inactive stores cannot be added, but a store the manager already has
      // can stay selected while other stores are added or removed.
      if (store.active === false && !currentStoreIds.includes(storeId)) {
        return res.status(400).json({
          message: `"${store.storeName}" is inactive. Activate it first or choose another store.`,
        });
      }

      selectedStores.push(store);
    }

    const primaryStore = selectedStores[0];
    const nextStoreIds = selectedStores.map((store) => store.storeId);
    const updatedAt = new Date();
    await userCollection.updateOne(
      { _id: manager._id },
      {
        $set: {
          storeId: primaryStore.storeId,
          storeName: primaryStore.storeName,
          storeIds: nextStoreIds,
          updatedAt,
        },
      }
    );

    const [products, orders] = await Promise.all([
      productCollection.find({}).toArray(),
      ordersCollection.find({}).toArray(),
    ]);
    const assignedStores = nextStoreIds.map(
      (storeId) =>
        storeMap.get(storeId) || {
          storeId,
          storeName: storeId,
          active: true,
        }
    );
    const summary = buildManagerSummary(
      {
        ...manager,
        storeId: primaryStore.storeId,
        storeName: primaryStore.storeName,
        storeIds: nextStoreIds,
        updatedAt,
      },
      primaryStore,
      products,
      orders,
      assignedStores
    );
    const managerName = manager.name || 'Manager';
    const storeNames = selectedStores.map((store) => store.storeName);

    res.json({
      message:
        storeNames.length === 1
          ? `${managerName} is now assigned to ${storeNames[0]}.`
          : `${managerName} can now manage ${storeNames.join(', ')}.`,
      manager: summary,
    });
  } catch (error) {
    console.error('Assign manager store error:', error);
    res
      .status(500)
      .json({ message: 'Failed to assign store. Please try again.' });
  }
});

/* ---------- Admin: users (all roles) ---------- */

app.get('/api/admin/users', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const [users, orders, catalog] = await Promise.all([
      userCollection.find({}).toArray(),
      ordersCollection.find({}).toArray(),
      getStoreCatalog(),
    ]);
    const storeNameById = new Map(
      catalog.map((store) => [store.storeId, store.storeName])
    );

    const summaries = users
      .map((user) => {
        const id = user._id.toString();
        const role = normalizeRole(user.role);
        const store =
          role === 'manager'
            ? getAssignedStore(user)
            : {
                storeId: String(user.storeId || '').trim(),
                storeName: String(user.storeName || '').trim(),
              };
        const storeNames =
          role === 'manager'
            ? getAssignedStoreIds(user).map(
                (storeId) =>
                  storeNameById.get(storeId) ||
                  (storeId === store.storeId ? store.storeName : storeId)
              )
            : store.storeName
              ? [store.storeName]
              : [];
        const userOrders = orders.filter((order) => order.userId === id);
        const totalSpent = userOrders
          .filter((order) => order.status === 'Delivered')
          .reduce((sum, order) => sum + (Number(order.totalAmount) || 0), 0);

        return {
          id,
          name: user.name || '',
          email: user.email || '',
          phone: user.phone || '',
          image: user.image || '',
          role,
          active: isUserActive(user),
          storeId: store.storeId,
          storeName: store.storeName,
          storeNames,
          orderCount: userOrders.length,
          totalSpent: roundMoney(totalSpent),
          createdAt: user.createdAt || null,
        };
      })
      .sort(
        (a, b) =>
          a.name.localeCompare(b.name) || a.email.localeCompare(b.email)
      );

    const summary = summaries.reduce(
      (counts, user) => {
        counts.total += 1;
        counts[user.role] = (counts[user.role] || 0) + 1;
        if (!user.active) counts.deactivated += 1;
        return counts;
      },
      { total: 0, admin: 0, manager: 0, customer: 0, deactivated: 0 }
    );

    res.json({ users: summaries, summary });
  } catch (error) {
    console.error('Admin users error:', error);
    res.status(500).json({ message: 'Failed to load users' });
  }
});

// Activates or deactivates any user. Deactivated users are signed out right
// away, cannot sign back in, and are rejected by the customer/staff APIs.
app.patch('/api/admin/users/:id/status', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const body = req.body || {};
    const targetId = String(req.params.id || '').trim();
    if (!OBJECT_ID_PATTERN.test(targetId)) {
      return res.status(400).json({ message: 'Invalid user id' });
    }

    if (typeof body.active !== 'boolean') {
      return res.status(400).json({ message: 'active must be true or false.' });
    }

    const target = await findUserById(targetId);

    if (!target) {
      return res.status(404).json({ message: 'User not found.' });
    }

    const targetRole = normalizeRole(target.role);
    const isSelf = target._id.toString() === req.authUser._id.toString();

    if (!body.active && isSelf) {
      return res
        .status(400)
        .json({ message: 'You cannot deactivate your own admin account.' });
    }

    if (!body.active && targetRole === 'admin') {
      const users = await userCollection.find({}).toArray();
      const otherActiveAdmins = users.filter(
        (user) =>
          user._id.toString() !== target._id.toString() &&
          normalizeRole(user.role) === 'admin' &&
          isUserActive(user)
      ).length;

      if (otherActiveAdmins === 0) {
        return res
          .status(400)
          .json({ message: 'At least one active admin account must remain.' });
      }
    }

    const now = new Date();
    await userCollection.updateOne(
      { _id: target._id },
      { $set: { active: body.active, updatedAt: now } }
    );

    if (!body.active) {
      // Sign the user out everywhere immediately. Better Auth stores the
      // session's userId as an ObjectId, but older rows may use a plain string,
      // so remove both shapes.
      await sessionCollection.deleteMany({
        $or: [{ userId: target._id }, { userId: target._id.toString() }],
      });
    }

    const label = target.name || target.email || 'This user';

    res.json({
      message: body.active
        ? `${label} has been activated.`
        : `${label} has been deactivated.`,
      user: {
        id: target._id.toString(),
        name: target.name || '',
        email: target.email || '',
        role: targetRole,
        active: body.active,
        storeId: getAssignedStore(target).storeId,
        storeName: getAssignedStore(target).storeName,
        updatedAt: now,
      },
    });
  } catch (error) {
    console.error('Update user status error:', error);
    res
      .status(500)
      .json({ message: 'Failed to update this user. Please try again.' });
  }
});

/* ---------- Admin: stores ---------- */

const buildStoreSummary = (store, { products, orders, users }) => {
  const storeId = store.storeId;
  const storeProducts = products.filter(
    (product) => product.storeId === storeId
  );
  const storeOrders = orders.filter((order) =>
    orderBelongsToStore(order, storeId)
  );
  const managerCount = users.filter(
    (user) =>
      normalizeRole(user.role) === 'manager' &&
      managerManagesStore(user, storeId)
  ).length;

  return {
    storeId,
    storeName: store.storeName,
    description: store.description || '',
    active: store.active !== false,
    productCount: storeProducts.length,
    managerCount,
    orderCount: storeOrders.length,
    revenue: sumOrderRevenue(storeOrders),
    createdAt: store.createdAt || null,
    updatedAt: store.updatedAt || null,
  };
};

app.get('/api/admin/stores', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const [stores, products, orders, users] = await Promise.all([
      storesCollection.find({}).toArray(),
      productCollection.find({}).toArray(),
      ordersCollection.find({}).toArray(),
      userCollection.find({}).toArray(),
    ]);

    const summaries = stores
      .map((store) =>
        buildStoreSummary(store, { products, orders, users })
      )
      .sort((a, b) => a.storeName.localeCompare(b.storeName));

    res.json({
      stores: summaries,
      summary: {
        total: summaries.length,
        active: summaries.filter((store) => store.active).length,
        inactive: summaries.filter((store) => !store.active).length,
      },
    });
  } catch (error) {
    console.error('Admin stores error:', error);
    res.status(500).json({ message: 'Failed to load stores' });
  }
});

app.post('/api/admin/stores', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const body = req.body || {};
    const parsed = parseStorePayload(body);
    if (parsed.error) {
      return res.status(400).json({ message: parsed.error });
    }

    const existingStores = await storesCollection.find({}).toArray();
    const duplicate = existingStores.find(
      (store) =>
        String(store.storeName || '').trim().toLowerCase() ===
        parsed.values.storeName.toLowerCase()
    );

    if (duplicate) {
      return res.status(409).json({
        message: `A store named "${parsed.values.storeName}" already exists.`,
      });
    }

    const now = new Date();
    const store = {
      storeId: await makeStoreId(parsed.values.storeName),
      storeName: parsed.values.storeName,
      description: parsed.values.description,
      active: typeof parsed.values.active === 'boolean' ? parsed.values.active : true,
      createdAt: now,
      updatedAt: now,
    };
    await storesCollection.insertOne(store);

    res.status(201).json({
      message: `Store "${store.storeName}" created successfully.`,
      store: buildStoreSummary(store, { products: [], orders: [], users: [] }),
    });
  } catch (error) {
    console.error('Create store error:', error);
    res
      .status(500)
      .json({ message: 'Failed to create the store. Please try again.' });
  }
});

app.patch('/api/admin/stores/:storeId', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const body = req.body || {};
    const storeId = String(req.params.storeId || '').trim();
    const store = await findStoreById(storeId);
    if (!store) {
      return res.status(404).json({ message: 'Store not found.' });
    }

    const parsed = parseStorePayload(body, { partial: true });
    if (parsed.error) {
      return res.status(400).json({ message: parsed.error });
    }

    const updates = parsed.values;

    if (updates.storeName && updates.storeName !== store.storeName) {
      const existingStores = await storesCollection.find({}).toArray();
      const duplicate = existingStores.find(
        (item) =>
          item.storeId !== store.storeId &&
          String(item.storeName || '').trim().toLowerCase() ===
            updates.storeName.toLowerCase()
      );

      if (duplicate) {
        return res.status(409).json({
          message: `A store named "${updates.storeName}" already exists.`,
        });
      }
    }

    const now = new Date();
    updates.updatedAt = now;

    const updatedStore = unwrapFindOneAndUpdate(
      await storesCollection.findOneAndUpdate(
        { storeId: store.storeId },
        { $set: updates },
        { returnDocument: 'after' }
      )
    );

    // A renamed store updates its products and assigned managers right away
    if (updates.storeName) {
      await Promise.all([
        productCollection.updateMany(
          { storeId: store.storeId },
          { $set: { storeName: updates.storeName, updatedAt: now } }
        ),
        userCollection.updateMany(
          { storeId: store.storeId },
          { $set: { storeName: updates.storeName, updatedAt: now } }
        ),
      ]);
    }

    const [products, orders, users] = await Promise.all([
      productCollection.find({}).toArray(),
      ordersCollection.find({}).toArray(),
      userCollection.find({}).toArray(),
    ]);
    const summary = buildStoreSummary(updatedStore, { products, orders, users });
    const onlyStatusChanged =
      Object.keys(updates).every((key) => key === 'active' || key === 'updatedAt');

    res.json({
      message: onlyStatusChanged
        ? `Store "${summary.storeName}" is now ${summary.active ? 'active' : 'inactive'}.`
        : `Store "${summary.storeName}" updated successfully.`,
      store: summary,
    });
  } catch (error) {
    console.error('Update store error:', error);
    res
      .status(500)
      .json({ message: 'Failed to update the store. Please try again.' });
  }
});

app.delete('/api/admin/stores/:storeId', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const storeId = String(req.params.storeId || '').trim();

    if (storeId === DEFAULT_STORE.storeId) {
      return res
        .status(400)
        .json({ message: 'The default store cannot be deleted.' });
    }

    const store = await findStoreById(storeId);
    if (!store) {
      return res.status(404).json({ message: 'Store not found.' });
    }

    const [products, orders, users] = await Promise.all([
      productCollection.find({}).toArray(),
      ordersCollection.find({}).toArray(),
      userCollection.find({}).toArray(),
    ]);
    const summary = buildStoreSummary(store, { products, orders, users });

    if (summary.managerCount > 0) {
      return res.status(409).json({
        message: `Remove this store from the ${summary.managerCount} store ${
          summary.managerCount === 1 ? 'manager' : 'managers'
        } who manage it (Manage Store Managers → Edit stores) before deleting it.`,
      });
    }

    if (summary.productCount > 0) {
      return res.status(409).json({
        message: `This store still has ${summary.productCount} ${
          summary.productCount === 1 ? 'product' : 'products'
        }. Move or delete them before deleting the store.`,
      });
    }

    if (summary.orderCount > 0) {
      return res.status(409).json({
        message:
          'This store has order history and cannot be deleted. Deactivate it instead.',
      });
    }

    await storesCollection.deleteOne({ _id: store._id });

    res.json({
      message: `Store "${store.storeName}" deleted successfully.`,
      storeId,
    });
  } catch (error) {
    console.error('Delete store error:', error);
    res
      .status(500)
      .json({ message: 'Failed to delete the store. Please try again.' });
  }
});

/* ---------- Store change requests (manager → admin review) + notifications ---------- */

const STORE_REQUEST_TYPE_LABELS = {
  add: 'Add store',
  update: 'Update store',
  delete: 'Delete store',
};

// "add the new store X" / "update X" / "delete X" used in messages
const storeRequestActionText = (request) => {
  if (request.type === 'add') {
    return `add the new store "${request.proposed?.storeName || request.storeName}"`;
  }
  if (request.type === 'update') {
    return `update "${request.storeName}"`;
  }
  return `delete "${request.storeName}"`;
};

const toStoreRequestDto = (request) => ({
  _id: request._id.toString(),
  id: request._id.toString(),
  type: request.type,
  status: request.status,
  requestedByUserId: request.requestedByUserId || null,
  requestedByName: request.requestedByName || '',
  requestedByEmail: request.requestedByEmail || '',
  managerStoreId: request.managerStoreId || null,
  managerStoreName: request.managerStoreName || '',
  targetStoreId: request.targetStoreId || null,
  storeName: request.storeName || '',
  currentStore: request.currentStore || null,
  proposed: request.proposed || null,
  reviewedByUserId: request.reviewedByUserId || null,
  reviewedByName: request.reviewedByName || '',
  reviewedByEmail: request.reviewedByEmail || '',
  reviewedAt: request.reviewedAt || null,
  reviewStartedAt: request.reviewStartedAt || null,
  rejectionReason: request.rejectionReason || '',
  appliedAt: request.appliedAt || null,
  appliedStoreId: request.appliedStoreId || null,
  appliedStoreName: request.appliedStoreName || '',
  createdAt: request.createdAt || null,
  updatedAt: request.updatedAt || null,
});

const buildStoreRequestSummary = (requests = []) => {
  const summary = {
    total: requests.length,
    pending: 0,
    reviewing: 0,
    open: 0,
    accepted: 0,
    rejected: 0,
    add: 0,
    update: 0,
    delete: 0,
  };

  for (const request of requests) {
    if (summary[request.status] !== undefined) summary[request.status] += 1;
    if (request.type && summary[request.type] !== undefined) {
      summary[request.type] += 1;
    }
  }

  summary.open = summary.pending + summary.reviewing;
  return summary;
};

// Open requests first (pending, then reviewing), then resolved ones; newest
// first inside each group.
const STORE_REQUEST_STATUS_RANK = {
  pending: 0,
  reviewing: 1,
  accepted: 2,
  rejected: 2,
};

const sortStoreRequestsForStaff = (requests = []) =>
  [...requests].sort((a, b) => {
    const rankDiff =
      (STORE_REQUEST_STATUS_RANK[a.status] ?? 3) -
      (STORE_REQUEST_STATUS_RANK[b.status] ?? 3);

    if (rankDiff !== 0) return rankDiff;

    const timeDiff =
      new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();

    return timeDiff !== 0
      ? timeDiff
      : String(b._id || '').localeCompare(String(a._id || ''));
  });

const findDuplicateStoreByName = async (storeName, { excludeStoreId = '' } = {}) => {
  const target = String(storeName || '').trim().toLowerCase();
  if (!target) return null;

  const stores = await storesCollection.find({}).toArray();

  return (
    stores.find(
      (store) =>
        store.storeId !== excludeStoreId &&
        String(store.storeName || '').trim().toLowerCase() === target
    ) || null
  );
};

const getStoreUsageCounts = async (storeId) => {
  const [productCount, orderCount] = await Promise.all([
    productCollection.countDocuments({ storeId }),
    ordersCollection.countDocuments(storeOrderFilter(storeId)),
  ]);

  return { productCount, orderCount };
};

// Live details of one of the signed-in manager's stores (the selected one, or
// their primary store), including whether a delete request is allowed.
const getManagerStoreInfo = async (user, requestedStoreId = '') => {
  const resolved = await resolveManagerStore(user, requestedStoreId);
  const assigned = resolved.store || getAssignedStore(user);
  const store = await findStoreById(assigned.storeId);
  const storeId = store?.storeId || assigned.storeId;
  const storeName = store?.storeName || assigned.storeName;
  const description = store?.description || '';
  const active = store ? store.active !== false : true;
  const isDefaultStore = storeId === DEFAULT_STORE.storeId;
  const { productCount, orderCount } = await getStoreUsageCounts(storeId);

  let deleteBlockReason = '';

  if (!store) {
    deleteBlockReason =
      'This store could not be found in the store catalog. Please contact an admin.';
  } else if (isDefaultStore) {
    deleteBlockReason = 'The default store cannot be deleted.';
  } else if (productCount > 0) {
    deleteBlockReason = `This store still has ${productCount} ${
      productCount === 1 ? 'product' : 'products'
    }. Move or delete them before requesting deletion.`;
  } else if (orderCount > 0) {
    deleteBlockReason =
      'This store has order history and cannot be deleted. Ask an admin to deactivate it instead.';
  }

  return {
    storeId,
    storeName,
    description,
    active,
    exists: Boolean(store),
    isDefaultStore,
    productCount,
    orderCount,
    canRequestDelete: !deleteBlockReason,
    deleteBlockReason,
  };
};

const buildNotificationHref = (notification) => {
  if (notification.audience === 'admin') return '/dashboard/admin/requests';
  if (notification.audience === 'manager') return '/dashboard/manager/my-store';
  return '/dashboard';
};

const toNotificationDto = (notification, userId) => ({
  _id: notification._id.toString(),
  id: notification._id.toString(),
  audience: notification.audience,
  type: notification.type || 'store_request',
  event: notification.event || 'submitted',
  title: notification.title || '',
  message: notification.message || '',
  requestId: notification.requestId || null,
  requestType: notification.requestType || '',
  requestStatus: notification.requestStatus || '',
  storeId: notification.storeId || null,
  storeName: notification.storeName || '',
  actorName: notification.actorName || '',
  actorEmail: notification.actorEmail || '',
  read:
    Array.isArray(notification.readByUserIds) &&
    notification.readByUserIds.includes(userId),
  createdAt: notification.createdAt || null,
  href: buildNotificationHref(notification),
});

const createNotification = async ({
  audience,
  recipientUserId = null,
  event,
  title,
  message,
  request,
  actor = null,
}) => {
  const now = new Date();

  await notificationsCollection.insertOne({
    audience,
    recipientUserId: recipientUserId ? String(recipientUserId) : null,
    type: 'store_request',
    event,
    title,
    message,
    requestId: request._id.toString(),
    requestType: request.type,
    requestStatus: request.status,
    storeId: request.appliedStoreId || request.targetStoreId || null,
    storeName: request.appliedStoreName || request.storeName || '',
    actorUserId: actor?.userId || null,
    actorName: actor?.name || '',
    actorEmail: actor?.email || '',
    readByUserIds: [],
    createdAt: now,
    updatedAt: now,
  });
};

// Admins share one notification feed; each admin keeps their own read state.
const getNotificationFilterForUser = (user) => {
  const role = normalizeRole(user?.role);
  const userId = user?._id?.toString() || '';

  if (role === 'admin') return { audience: 'admin' };
  if (role === 'manager') return { audience: 'manager', recipientUserId: userId };
  return null;
};

const isNotificationVisible = (notification, user) => {
  const role = normalizeRole(user?.role);
  const userId = user?._id?.toString() || '';

  if (notification.audience === 'admin') return role === 'admin';
  if (notification.audience === 'manager') {
    return (
      role === 'manager' &&
      String(notification.recipientUserId || '') === userId
    );
  }
  return false;
};

const countUnreadNotifications = (user) => {
  const filter = getNotificationFilterForUser(user);
  if (!filter) return Promise.resolve(0);

  return notificationsCollection.countDocuments({
    ...filter,
    readByUserIds: { $ne: user._id.toString() },
  });
};

const notifyAdminsOfStoreRequest = async (request, actor) => {
  const requesterName =
    request.requestedByName || request.requestedByEmail || 'A store manager';
  let message;

  if (request.type === 'add') {
    message = `${requesterName} requested to add a new store "${
      request.proposed?.storeName || request.storeName
    }".`;
  } else if (request.type === 'update') {
    const currentName = request.currentStore?.storeName || request.storeName;
    const nextName = request.proposed?.storeName || currentName;
    message =
      nextName !== currentName
        ? `${requesterName} requested to update "${currentName}" (rename to "${nextName}").`
        : `${requesterName} requested to update the details of "${currentName}".`;
  } else {
    message = `${requesterName} requested to delete the store "${request.storeName}".`;
  }

  await createNotification({
    audience: 'admin',
    event: 'submitted',
    title: `New store request: ${STORE_REQUEST_TYPE_LABELS[request.type] || 'Store request'}`,
    message,
    request,
    actor,
  });
};

const notifyManagerOfStoreRequest = async (request, event, reason = '') => {
  const recipientUserId = request.requestedByUserId;
  if (!recipientUserId) return;

  const storeLabel =
    request.appliedStoreName || request.storeName || 'your store';
  let title = '';
  let message = '';

  if (event === 'reviewing') {
    title = 'Store request is being reviewed';
    message = `An admin started reviewing your request to ${storeRequestActionText(
      request
    )}.`;
  } else if (event === 'accepted') {
    title = 'Store request accepted';

    if (request.type === 'add') {
      message = `Your request to add "${storeLabel}" was accepted. The store is live and added to the stores you manage — use the store switcher to open it.`;
    } else if (request.type === 'update') {
      message = `Your request to update "${storeLabel}" was accepted. The new store details are now live.`;
    } else {
      message = `Your request to delete "${storeLabel}" was accepted. The store has been removed.`;
    }
  } else if (event === 'rejected') {
    title = 'Store request rejected';
    message = `Your request to ${storeRequestActionText(request)} was rejected.${
      reason
        ? ` Reason: ${reason}`
        : ' You can send a new request with updated details.'
    }`;
  } else {
    return;
  }

  await createNotification({
    audience: 'manager',
    recipientUserId,
    event,
    title,
    message,
    request,
  });
};

// Removes a deleted store from every manager who managed it. If it was their
// primary store, the next store they manage becomes primary; managers left
// with no store fall back to the default store.
const removeStoreFromManagers = async (storeId, now) => {
  const managers = await userCollection
    .find({ $or: [{ storeId }, { storeIds: storeId }] })
    .toArray();

  for (const manager of managers) {
    const remainingIds = getAssignedStoreIds(manager).filter(
      (id) => id !== storeId
    );
    const primary = getAssignedStore(manager);

    if (primary.storeId !== storeId) {
      await userCollection.updateOne(
        { _id: manager._id },
        remainingIds.length > 1
          ? { $set: { storeIds: remainingIds, updatedAt: now } }
          : { $unset: { storeIds: '' }, $set: { updatedAt: now } }
      );
      continue;
    }

    if (remainingIds.length === 0) {
      await userCollection.updateOne(
        { _id: manager._id },
        {
          $unset: { storeId: '', storeName: '', storeIds: '' },
          $set: { updatedAt: now },
        }
      );
      continue;
    }

    const nextPrimaryId = remainingIds[0];
    const nextPrimaryStore = await findStoreById(nextPrimaryId);

    await userCollection.updateOne(
      { _id: manager._id },
      {
        $set: {
          storeId: nextPrimaryId,
          storeName: nextPrimaryStore?.storeName || nextPrimaryId,
          storeIds: remainingIds,
          updatedAt: now,
        },
      }
    );
  }
};

// Called after an admin accepts a request. Validates the manager and store one
// more time, then applies the change and returns { applied } or { status, error }.
const applyAcceptedStoreRequest = async (request, reviewer) => {
  const requester = await findUserById(request.requestedByUserId);

  if (
    !requester ||
    normalizeRole(requester.role) !== 'manager' ||
    !isUserActive(requester)
  ) {
    return {
      status: 409,
      error:
        'The requesting store manager account is no longer active. Reject this request instead.',
    };
  }

  // Update / delete requests target one store the manager manages. If an admin
  // removed that store from the manager since, the request can no longer apply.
  const requesterStoreIds = getAssignedStoreIds(requester);
  const requestStoreId =
    normalizeStoreId(request.targetStoreId) ||
    normalizeStoreId(request.managerStoreId);

  if (request.type !== 'add' && !requesterStoreIds.includes(requestStoreId)) {
    return {
      status: 409,
      error:
        'The manager no longer manages this store. Reject this request instead.',
    };
  }

  const now = new Date();

  if (request.type === 'add') {
    const parsed = parseStorePayload(request.proposed || {});
    if (parsed.error) return { status: 400, error: parsed.error };

    const duplicate = await findDuplicateStoreByName(parsed.values.storeName);
    if (duplicate) {
      return {
        status: 409,
        error: `A store named "${parsed.values.storeName}" already exists. Reject this request instead.`,
      };
    }

    const store = {
      storeId: await makeStoreId(parsed.values.storeName),
      storeName: parsed.values.storeName,
      description: parsed.values.description,
      active: true,
      createdAt: now,
      updatedAt: now,
    };
    await storesCollection.insertOne(store);

    // The new store is added to the stores the manager already manages. Their
    // existing primary store stays selected; the new store is reached through
    // the manager's store switcher.
    const currentStore = getAssignedStore(requester);
    const nextStoreIds = requesterStoreIds.includes(store.storeId)
      ? requesterStoreIds
      : [...requesterStoreIds, store.storeId];
    await userCollection.updateOne(
      { _id: requester._id },
      {
        $set: {
          storeId: currentStore.storeId,
          storeName: currentStore.storeName,
          storeIds: nextStoreIds,
          updatedAt: now,
        },
      }
    );

    return {
      applied: {
        appliedAt: now,
        appliedStoreId: store.storeId,
        appliedStoreName: store.storeName,
        autoRejected: [],
      },
    };
  }

  const store = await findStoreById(requestStoreId);
  if (!store) {
    return {
      status: 409,
      error: 'This store no longer exists. Reject this request instead.',
    };
  }

  if (request.type === 'update') {
    const parsed = parseStorePayload(request.proposed || {}, { partial: true });
    if (parsed.error) return { status: 400, error: parsed.error };

    const updates = parsed.values;
    const nextStoreName = updates.storeName ?? store.storeName;
    const nextDescription = updates.description ?? (store.description || '');
    const nameChanged = nextStoreName !== store.storeName;
    const descriptionChanged = nextDescription !== (store.description || '');

    if (!nameChanged && !descriptionChanged) {
      return {
        status: 409,
        error: 'The store already matches this request. Reject this request instead.',
      };
    }

    if (nameChanged) {
      const duplicate = await findDuplicateStoreByName(nextStoreName, {
        excludeStoreId: store.storeId,
      });

      if (duplicate) {
        return {
          status: 409,
          error: `A store named "${nextStoreName}" already exists. Reject this request instead.`,
        };
      }
    }

    const fieldsToSet = { updatedAt: now };
    if (nameChanged) fieldsToSet.storeName = nextStoreName;
    if (descriptionChanged) fieldsToSet.description = nextDescription;

    const updatedStore = unwrapFindOneAndUpdate(
      await storesCollection.findOneAndUpdate(
        { storeId: store.storeId },
        { $set: fieldsToSet },
        { returnDocument: 'after' }
      )
    );

    if (!updatedStore) {
      return {
        status: 409,
        error: 'This store no longer exists. Reject this request instead.',
      };
    }

    // A renamed store updates its products and assigned managers right away
    if (nameChanged) {
      await Promise.all([
        productCollection.updateMany(
          { storeId: store.storeId },
          { $set: { storeName: nextStoreName, updatedAt: now } }
        ),
        userCollection.updateMany(
          { storeId: store.storeId },
          { $set: { storeName: nextStoreName, updatedAt: now } }
        ),
      ]);
    }

    return {
      applied: {
        appliedAt: now,
        appliedStoreId: store.storeId,
        appliedStoreName: updatedStore.storeName,
        autoRejected: [],
      },
    };
  }

  // type === 'delete'
  if (store.storeId === DEFAULT_STORE.storeId) {
    return {
      status: 409,
      error: 'The default store cannot be deleted. Reject this request instead.',
    };
  }

  const { productCount, orderCount } = await getStoreUsageCounts(store.storeId);

  if (productCount > 0) {
    return {
      status: 409,
      error: `This store now has ${productCount} ${
        productCount === 1 ? 'product' : 'products'
      }. Move or delete them before approving the deletion, or reject the request.`,
    };
  }

  if (orderCount > 0) {
    return {
      status: 409,
      error:
        'This store has order history and cannot be deleted. Reject the request instead.',
    };
  }

  await storesCollection.deleteOne({ _id: store._id });

  // Managers who managed the deleted store lose it; a multi-store manager keeps
  // their other stores, a manager left with none falls back to the default store
  await removeStoreFromManagers(store.storeId, now);

  // Any other open request for the same store can no longer be applied
  const otherOpenRequests = await storeRequestsCollection
    .find({
      _id: { $ne: request._id },
      targetStoreId: store.storeId,
      status: { $in: STORE_REQUEST_OPEN_STATUSES },
    })
    .toArray();
  const reviewerFields = {
    reviewedByUserId: reviewer._id.toString(),
    reviewedByName: reviewer.name || '',
    reviewedByEmail: reviewer.email || '',
    reviewedAt: now,
  };
  const autoRejected = [];

  for (const other of otherOpenRequests) {
    const rejectedDoc = unwrapFindOneAndUpdate(
      await storeRequestsCollection.findOneAndUpdate(
        { _id: other._id, status: { $in: STORE_REQUEST_OPEN_STATUSES } },
        {
          $set: {
            status: 'rejected',
            ...reviewerFields,
            rejectionReason: 'The store was deleted.',
            updatedAt: now,
          },
        },
        { returnDocument: 'after' }
      )
    );

    if (!rejectedDoc) continue;

    autoRejected.push(rejectedDoc);
    await notifyManagerOfStoreRequest(
      rejectedDoc,
      'rejected',
      rejectedDoc.rejectionReason
    ).catch((error) => console.error('Store request notification error:', error));
  }

  return {
    applied: {
      appliedAt: now,
      appliedStoreId: store.storeId,
      appliedStoreName: store.storeName,
      autoRejected,
    },
  };
};

/* ---------- Store manager: store change requests ---------- */

app.get('/api/manager/store-requests', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const resolved = await resolveManagerStore(req.authUser, req.query.storeId);
    if (resolved.error) {
      return res
        .status(resolved.error.status)
        .json({ message: resolved.error.message });
    }

    const userId = req.authUser._id.toString();
    const [requests, store] = await Promise.all([
      storeRequestsCollection.find({ requestedByUserId: userId }).toArray(),
      getManagerStoreInfo(req.authUser, resolved.store.storeId),
    ]);
    const sorted = sortStoreRequestsForStaff(requests);
    const openRequest =
      sorted.find((item) =>
        STORE_REQUEST_OPEN_STATUSES.includes(item.status)
      ) || null;

    res.json({
      store,
      stores: resolved.stores,
      requests: sorted.map(toStoreRequestDto),
      summary: buildStoreRequestSummary(requests),
      openRequest: openRequest ? toStoreRequestDto(openRequest) : null,
    });
  } catch (error) {
    console.error('Manager store requests error:', error);
    res.status(500).json({ message: 'Failed to load store requests' });
  }
});

// A store manager asks an admin to add a new store, update their store details
// or delete their store. Nothing changes until an admin accepts the request.
app.post('/api/manager/store-requests', requireAuth, requireRole('manager'), async (req, res) => {
  try {
    const body = req.body || {};
    const type = String(body.type || '').trim().toLowerCase();

    if (!STORE_REQUEST_TYPES.includes(type)) {
      return res.status(400).json({
        message: 'Choose a valid request type: add, update or delete.',
      });
    }

    const userId = req.authUser._id.toString();
    const openRequest = await storeRequestsCollection.findOne({
      requestedByUserId: userId,
      status: { $in: STORE_REQUEST_OPEN_STATUSES },
    });

    if (openRequest) {
      return res.status(409).json({
        message:
          'You already have a store request waiting for admin review. Wait for it to be resolved before sending another.',
      });
    }

    // "add" requests add a brand-new store to the manager's store list, starting
    // from their primary store. Update / delete requests target the store the
    // manager currently has selected in the store switcher.
    let targetStore;

    if (type === 'add') {
      const primary = getAssignedStore(req.authUser);
      targetStore = { storeId: primary.storeId, storeName: primary.storeName };
    } else {
      const resolved = await resolveManagerStore(req.authUser, body.storeId);
      if (resolved.error) {
        return res
          .status(resolved.error.status)
          .json({ message: resolved.error.message });
      }
      targetStore = {
        storeId: resolved.store.storeId,
        storeName: resolved.store.storeName,
      };
    }

    const currentStoreDoc = await findStoreById(targetStore.storeId);
    const now = new Date();
    const request = {
      type,
      status: 'pending',
      requestedByUserId: userId,
      requestedByName: req.authUser.name || '',
      requestedByEmail: req.authUser.email || '',
      managerStoreId: targetStore.storeId,
      managerStoreName: currentStoreDoc?.storeName || targetStore.storeName,
      targetStoreId: type === 'add' ? null : targetStore.storeId,
      storeName: '',
      currentStore: null,
      proposed: null,
      reviewedByUserId: null,
      reviewedByName: '',
      reviewedByEmail: '',
      reviewedAt: null,
      reviewStartedAt: null,
      rejectionReason: '',
      appliedAt: null,
      appliedStoreId: null,
      appliedStoreName: '',
      createdAt: now,
      updatedAt: now,
    };

    if (type === 'add') {
      const parsed = parseStorePayload({
        storeName: body.storeName,
        description: body.description,
      });

      if (parsed.error) {
        return res.status(400).json({ message: parsed.error });
      }

      const duplicate = await findDuplicateStoreByName(parsed.values.storeName);
      if (duplicate) {
        return res.status(409).json({
          message: `A store named "${parsed.values.storeName}" already exists.`,
        });
      }

      request.storeName = parsed.values.storeName;
      request.proposed = {
        storeName: parsed.values.storeName,
        description: parsed.values.description,
      };
    } else {
      if (!currentStoreDoc) {
        return res.status(404).json({
          message:
            'Your store could not be found in the store catalog. Please contact an admin.',
        });
      }

      request.currentStore = {
        storeId: currentStoreDoc.storeId,
        storeName: currentStoreDoc.storeName,
        description: currentStoreDoc.description || '',
        active: currentStoreDoc.active !== false,
      };
      request.storeName = currentStoreDoc.storeName;

      if (type === 'update') {
        const payload = {};
        if (body.storeName !== undefined) payload.storeName = body.storeName;
        if (body.description !== undefined) {
          payload.description = body.description;
        }

        const parsed = parseStorePayload(payload, { partial: true });
        if (parsed.error) {
          return res.status(400).json({ message: parsed.error });
        }

        const nextStoreName =
          parsed.values.storeName ?? currentStoreDoc.storeName;
        const nextDescription =
          parsed.values.description ?? (currentStoreDoc.description || '');
        const nameChanged = nextStoreName !== currentStoreDoc.storeName;
        const descriptionChanged =
          nextDescription !== (currentStoreDoc.description || '');

        if (!nameChanged && !descriptionChanged) {
          return res.status(400).json({
            message: 'Your request does not change the store name or description.',
          });
        }

        if (nameChanged) {
          const duplicate = await findDuplicateStoreByName(nextStoreName, {
            excludeStoreId: currentStoreDoc.storeId,
          });

          if (duplicate) {
            return res.status(409).json({
              message: `A store named "${nextStoreName}" already exists.`,
            });
          }
        }

        request.proposed = {
          storeName: nextStoreName,
          description: nextDescription,
        };
      }

      if (type === 'delete') {
        if (currentStoreDoc.storeId === DEFAULT_STORE.storeId) {
          return res
            .status(400)
            .json({ message: 'The default store cannot be deleted.' });
        }

        const { productCount, orderCount } = await getStoreUsageCounts(
          currentStoreDoc.storeId
        );

        if (productCount > 0) {
          return res.status(409).json({
            message: `Your store still has ${productCount} ${
              productCount === 1 ? 'product' : 'products'
            }. Move or delete them before requesting deletion.`,
          });
        }

        if (orderCount > 0) {
          return res.status(409).json({
            message:
              'Your store has order history and cannot be deleted. Ask an admin to deactivate it instead.',
          });
        }
      }
    }

    const result = await storeRequestsCollection.insertOne(request);
    request._id = result.insertedId;

    await notifyAdminsOfStoreRequest(request, {
      userId,
      name: req.authUser.name || '',
      email: req.authUser.email || '',
    }).catch((error) => console.error('Store request notification error:', error));

    res.status(201).json({
      message: `Your request to ${storeRequestActionText(request)} was sent to the admin for approval.`,
      request: toStoreRequestDto(request),
    });
  } catch (error) {
    console.error('Create store request error:', error);
    res
      .status(500)
      .json({ message: 'Failed to submit the store request. Please try again.' });
  }
});

/* ---------- Admin: store change requests (review) ---------- */

app.get('/api/admin/store-requests', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const statusFilter = String(req.query.status || '').trim().toLowerCase();
    const typeFilter = String(req.query.type || '').trim().toLowerCase();
    const allRequests = await storeRequestsCollection.find({}).toArray();
    const summary = buildStoreRequestSummary(allRequests);
    let filtered = allRequests;

    if (statusFilter === 'open') {
      filtered = filtered.filter((item) =>
        STORE_REQUEST_OPEN_STATUSES.includes(item.status)
      );
    } else if (STORE_REQUEST_STATUSES.includes(statusFilter)) {
      filtered = filtered.filter((item) => item.status === statusFilter);
    }

    if (STORE_REQUEST_TYPES.includes(typeFilter)) {
      filtered = filtered.filter((item) => item.type === typeFilter);
    }

    res.json({
      requests: sortStoreRequestsForStaff(filtered).map(toStoreRequestDto),
      summary,
    });
  } catch (error) {
    console.error('Admin store requests error:', error);
    res.status(500).json({ message: 'Failed to load store requests' });
  }
});

// Moves a store request through reviewing → accepted / rejected.
// - reviewing: pending → reviewing (no store change yet)
// - rejected:  closes the request and stores the optional reason
// - accepted:  applies the add / update / delete to the store catalog
app.patch('/api/admin/store-requests/:id/review', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const requestId = String(req.params.id || '').trim();
    if (!OBJECT_ID_PATTERN.test(requestId)) {
      return res.status(400).json({ message: 'Invalid store request id' });
    }

    const decision = String(req.body?.decision || '').trim().toLowerCase();
    if (!['reviewing', 'accepted', 'rejected'].includes(decision)) {
      return res.status(400).json({
        message:
          'Choose whether to start reviewing, accept or reject this store request.',
      });
    }

    const reason = String(req.body?.reason ?? '').trim();
    if (reason.length > STORE_REQUEST_REASON_MAX) {
      return res.status(400).json({
        message: `Reason cannot be longer than ${STORE_REQUEST_REASON_MAX} characters.`,
      });
    }

    const existing = await storeRequestsCollection.findOne({
      _id: new ObjectId(requestId),
    });

    if (!existing) {
      return res.status(404).json({ message: 'Store request not found.' });
    }

    if (!STORE_REQUEST_OPEN_STATUSES.includes(existing.status)) {
      return res.status(409).json({
        message: `This store request has already been ${existing.status}.`,
      });
    }

    const now = new Date();
    const reviewerFields = {
      reviewedByUserId: req.authUser._id.toString(),
      reviewedByName: req.authUser.name || '',
      reviewedByEmail: req.authUser.email || '',
    };

    if (decision === 'reviewing') {
      if (existing.status === 'reviewing') {
        return res
          .status(409)
          .json({ message: 'This store request is already being reviewed.' });
      }

      const updated = unwrapFindOneAndUpdate(
        await storeRequestsCollection.findOneAndUpdate(
          { _id: existing._id, status: 'pending' },
          {
            $set: {
              status: 'reviewing',
              ...reviewerFields,
              reviewStartedAt: now,
              updatedAt: now,
            },
          },
          { returnDocument: 'after' }
        )
      );

      if (!updated) {
        return res.status(409).json({
          message:
            'This store request was just updated somewhere else. Please refresh and try again.',
        });
      }

      await notifyManagerOfStoreRequest(updated, 'reviewing').catch((error) =>
        console.error('Store request notification error:', error)
      );

      return res.json({
        message: `You started reviewing the request to ${storeRequestActionText(
          updated
        )}.`,
        request: toStoreRequestDto(updated),
      });
    }

    if (decision === 'rejected') {
      const updated = unwrapFindOneAndUpdate(
        await storeRequestsCollection.findOneAndUpdate(
          { _id: existing._id, status: { $in: STORE_REQUEST_OPEN_STATUSES } },
          {
            $set: {
              status: 'rejected',
              ...reviewerFields,
              reviewedAt: now,
              rejectionReason: reason,
              updatedAt: now,
            },
          },
          { returnDocument: 'after' }
        )
      );

      if (!updated) {
        return res.status(409).json({
          message:
            'This store request was just reviewed somewhere else. Please refresh and try again.',
        });
      }

      await notifyManagerOfStoreRequest(updated, 'rejected', reason).catch(
        (error) => console.error('Store request notification error:', error)
      );

      return res.json({
        message: `The request to ${storeRequestActionText(updated)} was rejected.`,
        request: toStoreRequestDto(updated),
      });
    }

    // Accept: claim the request first so two admins can never apply the same
    // request twice, then validate and apply the store change. If applying
    // fails, the request is reopened so the admin can reject it or retry.
    const previousStatus = existing.status;
    // Remember who started the review (if anyone) so a failed accept restores it
    const previousReviewerFields = {
      reviewedByUserId: existing.reviewedByUserId || null,
      reviewedByName: existing.reviewedByName || '',
      reviewedByEmail: existing.reviewedByEmail || '',
    };
    const claimed = unwrapFindOneAndUpdate(
      await storeRequestsCollection.findOneAndUpdate(
        { _id: existing._id, status: { $in: STORE_REQUEST_OPEN_STATUSES } },
        {
          $set: {
            status: 'accepted',
            ...reviewerFields,
            reviewedAt: now,
            rejectionReason: '',
            updatedAt: now,
          },
        },
        { returnDocument: 'after' }
      )
    );

    if (!claimed) {
      return res.status(409).json({
        message:
          'This store request was just reviewed somewhere else. Please refresh and try again.',
      });
    }

    let outcome;

    try {
      outcome = await applyAcceptedStoreRequest(claimed, req.authUser);
    } catch (error) {
      console.error('Apply store request error:', error);
      outcome = {
        status: 500,
        error:
          'Failed to apply the store change. The request is still open; please try again.',
      };
    }

    if (outcome.error) {
      await storeRequestsCollection.updateOne(
        { _id: claimed._id },
        {
          $set: {
            status: previousStatus,
            ...previousReviewerFields,
            reviewedAt: null,
            rejectionReason: '',
            updatedAt: new Date(),
          },
        }
      );

      return res.status(outcome.status || 400).json({ message: outcome.error });
    }

    const { autoRejected = [], ...applied } = outcome.applied;
    const finalised = unwrapFindOneAndUpdate(
      await storeRequestsCollection.findOneAndUpdate(
        { _id: claimed._id },
        { $set: { ...applied, updatedAt: new Date() } },
        { returnDocument: 'after' }
      )
    );

    await notifyManagerOfStoreRequest(finalised, 'accepted').catch((error) =>
      console.error('Store request notification error:', error)
    );

    let message;

    if (finalised.type === 'add') {
      message = `Store "${finalised.appliedStoreName}" was created and added to the stores managed by ${
        finalised.requestedByName || 'the manager'
      }.`;
    } else if (finalised.type === 'update') {
      message = `Store "${finalised.appliedStoreName}" was updated successfully.`;
    } else {
      message = `Store "${finalised.appliedStoreName}" was deleted successfully.`;
    }

    res.json({
      message,
      request: toStoreRequestDto(finalised),
      autoRejected: autoRejected.map(toStoreRequestDto),
    });
  } catch (error) {
    console.error('Review store request error:', error);
    res
      .status(500)
      .json({ message: 'Failed to review the store request. Please try again.' });
  }
});

/* ---------- Notifications (admin store requests + manager outcomes) ---------- */

app.get('/api/notifications', requireAuth, async (req, res) => {
  try {
    const filter = getNotificationFilterForUser(req.authUser);

    if (!filter) {
      return res.json({ notifications: [], unreadCount: 0 });
    }

    const userId = req.authUser._id.toString();
    const [notifications, unreadCount] = await Promise.all([
      notificationsCollection
        .find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .limit(NOTIFICATION_LIST_LIMIT)
        .toArray(),
      countUnreadNotifications(req.authUser),
    ]);

    res.json({
      notifications: notifications.map((item) =>
        toNotificationDto(item, userId)
      ),
      unreadCount,
    });
  } catch (error) {
    console.error('Notifications error:', error);
    res.status(500).json({ message: 'Failed to load notifications' });
  }
});

app.patch('/api/notifications/read-all', requireAuth, async (req, res) => {
  try {
    const filter = getNotificationFilterForUser(req.authUser);

    if (!filter) {
      return res.json({
        message: 'All notifications marked as read.',
        unreadCount: 0,
      });
    }

    const userId = req.authUser._id.toString();
    const now = new Date();

    await notificationsCollection.updateMany(
      { ...filter, readByUserIds: { $ne: userId } },
      { $addToSet: { readByUserIds: userId }, $set: { updatedAt: now } }
    );

    res.json({
      message: 'All notifications marked as read.',
      unreadCount: 0,
    });
  } catch (error) {
    console.error('Mark all notifications read error:', error);
    res
      .status(500)
      .json({ message: 'Failed to update notifications. Please try again.' });
  }
});

app.patch('/api/notifications/:id/read', requireAuth, async (req, res) => {
  try {
    const notificationId = String(req.params.id || '').trim();
    if (!OBJECT_ID_PATTERN.test(notificationId)) {
      return res.status(400).json({ message: 'Invalid notification id' });
    }

    const notification = await notificationsCollection.findOne({
      _id: new ObjectId(notificationId),
    });

    if (!notification || !isNotificationVisible(notification, req.authUser)) {
      return res.status(404).json({ message: 'Notification not found.' });
    }

    const userId = req.authUser._id.toString();
    const now = new Date();
    const updated = unwrapFindOneAndUpdate(
      await notificationsCollection.findOneAndUpdate(
        { _id: notification._id },
        { $addToSet: { readByUserIds: userId }, $set: { updatedAt: now } },
        { returnDocument: 'after' }
      )
    );
    const unreadCount = await countUnreadNotifications(req.authUser);

    res.json({
      message: 'Notification marked as read.',
      notification: toNotificationDto(updated || notification, userId),
      unreadCount,
    });
  } catch (error) {
    console.error('Mark notification read error:', error);
    res
      .status(500)
      .json({ message: 'Failed to update the notification. Please try again.' });
  }
});

/* ---------- Admin: products (all stores) ---------- */

app.get('/api/admin/products', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const [products, stores] = await Promise.all([
      productCollection.find({}).sort({ createdAt: -1, _id: -1 }).toArray(),
      getStoreCatalog(),
    ]);

    res.json({
      products,
      stores,
      categories: await getApprovedCategoryNames(),
      lowStockThreshold: LOW_STOCK_THRESHOLD,
    });
  } catch (error) {
    console.error('Admin products error:', error);
    res.status(500).json({ message: 'Failed to load products' });
  }
});

/* ---------- Admin: categories (review manager requests) ---------- */

app.get('/api/admin/categories', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const categories = await categoriesCollection.find({}).toArray();
    const usersById = await resolveCategoryUsers(categories);
    const sorted = sortCategoriesForStaff(categories);

    res.json({
      categories: sorted.map((category) => toCategoryDto(category, usersById)),
      summary: {
        total: categories.length,
        approved: categories.filter(
          (category) => category.status === 'approved'
        ).length,
        pending: categories.filter(
          (category) => category.status === 'pending'
        ).length,
        rejected: categories.filter(
          (category) => category.status === 'rejected'
        ).length,
      },
    });
  } catch (error) {
    console.error('Admin categories error:', error);
    res.status(500).json({ message: 'Failed to load categories' });
  }
});

// Approves or rejects a pending category request. Approved categories become
// usable immediately in product forms and on the storefront.
app.patch('/api/admin/categories/:id/review', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const categoryId = String(req.params.id || '').trim();
    if (!OBJECT_ID_PATTERN.test(categoryId)) {
      return res.status(400).json({ message: 'Invalid category id' });
    }

    const decision = String(req.body?.decision || '').trim().toLowerCase();
    if (decision !== 'approved' && decision !== 'rejected') {
      return res.status(400).json({
        message: 'Choose whether to approve or reject this category request.',
      });
    }

    const reason = normalizeCategoryName(req.body?.reason ?? '');
    if (reason.length > CATEGORY_REJECTION_REASON_MAX) {
      return res.status(400).json({
        message: `Rejection reason cannot be longer than ${CATEGORY_REJECTION_REASON_MAX} characters.`,
      });
    }

    const existing = await categoriesCollection.findOne({
      _id: new ObjectId(categoryId),
    });

    if (!existing) {
      return res.status(404).json({ message: 'Category not found' });
    }

    if (existing.status !== 'pending') {
      return res.status(409).json({
        message: `"${existing.name}" has already been ${existing.status === 'approved' ? 'approved' : 'rejected'}.`,
      });
    }

    const now = new Date();
    const updated = unwrapFindOneAndUpdate(
      await categoriesCollection.findOneAndUpdate(
        { _id: existing._id, status: 'pending' },
        {
          $set: {
            status: decision,
            reviewedByUserId: req.authUser._id.toString(),
            reviewedAt: now,
            rejectionReason: decision === 'rejected' ? reason : '',
            updatedAt: now,
          },
        },
        { returnDocument: 'after' }
      )
    );

    if (!updated) {
      return res.status(409).json({
        message:
          'This category request was just reviewed somewhere else. Please refresh and try again.',
      });
    }

    const usersById = await resolveCategoryUsers([updated]);

    res.json({
      message:
        decision === 'approved'
          ? `Category "${updated.name}" is now approved and available for products.`
          : `Category "${updated.name}" was rejected.`,
      category: toCategoryDto(updated, usersById),
    });
  } catch (error) {
    console.error('Review category error:', error);
    res
      .status(500)
      .json({ message: 'Failed to review the category request. Please try again.' });
  }
});

// Adds a product to whichever store the admin picks
app.post('/api/admin/products', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const body = req.body || {};
    const store = await findStoreById(body.storeId);
    if (!store) {
      return res.status(400).json({ message: 'Please choose a valid store.' });
    }
    if (store.active === false) {
      return res.status(400).json({
        message: 'That store is inactive. Activate it first or choose another store.',
      });
    }

    const parsed = parseProductPayload(body, await getApprovedCategoryNames());
    if (parsed.error) {
      return res.status(400).json({ message: parsed.error });
    }

    const now = new Date();
    const product = {
      ...parsed.values,
      storeId: store.storeId,
      storeName: store.storeName,
      rating: 0,
      reviewCount: 0,
      isFeatured: false,
      createdAt: now,
      updatedAt: now,
    };
    const result = await productCollection.insertOne(product);
    const savedProduct = { _id: result.insertedId, ...product };

    await logManualStockAdjustment({
      product: savedProduct,
      previousStock: 0,
      newStock: savedProduct.stock,
      actorId: req.authUser._id.toString(),
      actorRole: 'admin',
      note: 'Initial stock set when the product was added',
    }).catch((error) => console.error('Stock adjustment log error:', error));

    res.status(201).json({
      message: 'Product added successfully.',
      product: savedProduct,
    });
  } catch (error) {
    console.error('Admin add product error:', error);
    res
      .status(500)
      .json({ message: 'Failed to add product. Please try again.' });
  }
});

// Updates any product and optionally moves it to another store
app.put('/api/admin/products/:id', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const body = req.body || {};
    const productId = String(req.params.id || '').trim();
    if (!OBJECT_ID_PATTERN.test(productId)) {
      return res.status(400).json({ message: 'Invalid product id' });
    }

    const existing = await productCollection.findOne({
      _id: new ObjectId(productId),
    });

    if (!existing) {
      return res.status(404).json({ message: 'Product not found.' });
    }

    let store = null;

    if (body.storeId !== undefined) {
      store = await findStoreById(body.storeId);

      if (!store) {
        return res
          .status(400)
          .json({ message: 'Please choose a valid store.' });
      }
      if (store.active === false && store.storeId !== existing.storeId) {
        return res.status(400).json({
          message:
            'That store is inactive. Activate it first or keep the product in its current store.',
        });
      }
    }

    const parsed = parseProductPayload(body, await getApprovedCategoryNames());
    if (parsed.error) {
      return res.status(400).json({ message: parsed.error });
    }

    const updatedAt = new Date();
    const updates = { ...parsed.values, updatedAt };

    if (store) {
      updates.storeId = store.storeId;
      updates.storeName = store.storeName;
    }

    await productCollection.updateOne({ _id: existing._id }, { $set: updates });

    await logManualStockAdjustment({
      product: { ...existing, ...updates },
      previousStock: toStockNumber(existing.stock),
      newStock: updates.stock,
      actorId: req.authUser._id.toString(),
      actorRole: 'admin',
      note: 'Stock updated from the admin product form',
    }).catch((error) => console.error('Stock adjustment log error:', error));

    res.json({
      message: 'Product updated successfully.',
      product: { ...existing, ...updates },
    });
  } catch (error) {
    console.error('Admin update product error:', error);
    res
      .status(500)
      .json({ message: 'Failed to update product. Please try again.' });
  }
});

// Deletes any product. Past orders keep their saved item snapshots.
app.delete('/api/admin/products/:id', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const productId = String(req.params.id || '').trim();

    if (!OBJECT_ID_PATTERN.test(productId)) {
      return res.status(400).json({ message: 'Invalid product id' });
    }

    const existing = await productCollection.findOne({
      _id: new ObjectId(productId),
    });

    if (!existing) {
      return res.status(404).json({ message: 'Product not found.' });
    }

    await productCollection.deleteOne({ _id: existing._id });

    res.json({
      message: `"${existing.name}" was deleted successfully.`,
      productId,
    });
  } catch (error) {
    console.error('Admin delete product error:', error);
    res
      .status(500)
      .json({ message: 'Failed to delete product. Please try again.' });
  }
});

app.get('/api/admin/coupons', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const coupons = await couponsCollection.find({}).sort({ code: 1 }).toArray();
    res.json({ coupons: coupons.map(toAdminCoupon) });
  } catch (error) {
    console.error('Admin coupons error:', error);
    res.status(500).json({ message: 'Failed to load coupons' });
  }
});

app.post('/api/admin/coupons', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const body = req.body || {};
    const code = String(body.code ?? '').trim().toUpperCase();
    if (!COUPON_CODE_PATTERN.test(code)) {
      return res.status(400).json({
        message:
          'Coupon code must be 3–20 characters using letters, numbers, hyphens or underscores.',
      });
    }

    const type = String(body.type ?? '').trim().toLowerCase();
    if (!['percent', 'fixed'].includes(type)) {
      return res.status(400).json({ message: 'Coupon type must be percent or fixed.' });
    }

    const value = Number(body.value);
    if (!Number.isFinite(value) || value <= 0) {
      return res.status(400).json({ message: 'Discount value must be greater than 0.' });
    }
    if (!hasAtMostTwoDecimals(value)) {
      return res
        .status(400)
        .json({ message: 'Discount value can have at most 2 decimal places.' });
    }
    if (type === 'percent' && value > 90) {
      return res
        .status(400)
        .json({ message: 'Percentage discount cannot be more than 90%.' });
    }
    if (type === 'fixed' && value > 10000) {
      return res
        .status(400)
        .json({ message: 'Fixed discount cannot be more than $10,000.' });
    }

    const rawMinOrder = body.minOrder;
    const minOrder =
      rawMinOrder === undefined ||
      rawMinOrder === null ||
      String(rawMinOrder).trim() === ''
        ? 0
        : Number(rawMinOrder);

    if (
      !Number.isFinite(minOrder) ||
      minOrder < 0 ||
      minOrder > 100000 ||
      !hasAtMostTwoDecimals(minOrder)
    ) {
      return res.status(400).json({
        message: 'Minimum order must be between 0 and 100000 (up to 2 decimals).',
      });
    }

    const description = String(body.description ?? '').trim();
    if (description.length > 120) {
      return res
        .status(400)
        .json({ message: 'Description cannot be longer than 120 characters.' });
    }

    // Optional last valid day (YYYY-MM-DD, UTC). Empty means the coupon never expires.
    const rawExpiryDate = String(body.expiryDate ?? '').trim();
    let expiryDate = null;

    if (rawExpiryDate) {
      if (!isValidCouponDate(rawExpiryDate)) {
        return res.status(400).json({
          message: 'Expiry date must be a valid date in YYYY-MM-DD format.',
        });
      }
      if (rawExpiryDate < new Date().toISOString().slice(0, 10)) {
        return res
          .status(400)
          .json({ message: 'Expiry date cannot be in the past.' });
      }
      expiryDate = rawExpiryDate;
    }

    // Optional maximum number of times the coupon can be used. Empty means unlimited.
    const rawUsageLimit = body.usageLimit;
    let usageLimit = null;

    if (
      rawUsageLimit !== undefined &&
      rawUsageLimit !== null &&
      String(rawUsageLimit).trim() !== ''
    ) {
      const usageText = String(rawUsageLimit).trim();
      const parsedLimit = Number(usageText);

      if (
        !/^\d+$/.test(usageText) ||
        !Number.isSafeInteger(parsedLimit) ||
        parsedLimit < 1 ||
        parsedLimit > MAX_COUPON_USAGE_LIMIT
      ) {
        return res.status(400).json({
          message: 'Usage limit must be a whole number between 1 and 1000000.',
        });
      }
      usageLimit = parsedLimit;
    }

    const duplicate = await couponsCollection.findOne({
      code: { $in: [code, code.toLowerCase()] },
    });
    if (duplicate) {
      return res
        .status(409)
        .json({ message: `A coupon with the code ${code} already exists.` });
    }

    const now = new Date();
    const coupon = {
      code,
      type,
      value: roundMoney(value),
      minOrder: roundMoney(minOrder),
      description,
      expiryDate,
      usageLimit,
      usedCount: 0,
      active: typeof body.active === 'boolean' ? body.active : true,
      isSample: false,
      createdAt: now,
      updatedAt: now,
    };
    const result = await couponsCollection.insertOne(coupon);

    res.status(201).json({
      message: `Coupon ${code} created successfully.`,
      coupon: toAdminCoupon({ _id: result.insertedId, ...coupon }),
    });
  } catch (error) {
    console.error('Create coupon error:', error);
    res.status(500).json({ message: 'Failed to create coupon. Please try again.' });
  }
});

app.patch('/api/admin/coupons/:id', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const body = req.body || {};
    const couponId = String(req.params.id || '').trim();
    if (!OBJECT_ID_PATTERN.test(couponId)) {
      return res.status(400).json({ message: 'Invalid coupon id' });
    }

    if (typeof body.active !== 'boolean') {
      return res.status(400).json({ message: 'active must be true or false.' });
    }

    const updatedCoupon = unwrapFindOneAndUpdate(
      await couponsCollection.findOneAndUpdate(
        { _id: new ObjectId(couponId) },
        { $set: { active: body.active, updatedAt: new Date() } },
        { returnDocument: 'after' }
      )
    );

    if (!updatedCoupon) {
      return res.status(404).json({ message: 'Coupon not found.' });
    }

    res.json({
      message: updatedCoupon.active
        ? `Coupon ${updatedCoupon.code} is now active.`
        : `Coupon ${updatedCoupon.code} has been paused.`,
      coupon: toAdminCoupon(updatedCoupon),
    });
  } catch (error) {
    console.error('Toggle coupon error:', error);
    res.status(500).json({ message: 'Failed to update coupon. Please try again.' });
  }
});

app.delete('/api/admin/coupons/:id', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const couponId = String(req.params.id || '').trim();

    if (!OBJECT_ID_PATTERN.test(couponId)) {
      return res.status(400).json({ message: 'Invalid coupon id' });
    }

    const coupon = await couponsCollection.findOne({
      _id: new ObjectId(couponId),
    });

    if (!coupon) {
      return res.status(404).json({ message: 'Coupon not found.' });
    }

    await couponsCollection.deleteOne({ _id: coupon._id });

    res.json({ message: `Coupon ${coupon.code} deleted successfully.` });
  } catch (error) {
    console.error('Delete coupon error:', error);
    res.status(500).json({ message: 'Failed to delete coupon. Please try again.' });
  }
});

// Every order across all stores (newest first) for the admin Manage Orders page.
app.get('/api/admin/orders', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const orders = await ordersCollection
      .find({})
      .sort({ createdAt: -1 })
      .toArray();

    res.json({ orders, statuses: MANAGER_ORDER_STATUSES });
  } catch (error) {
    console.error('Admin orders error:', error);
    res.status(500).json({ message: 'Failed to load orders' });
  }
});

app.get('/api/admin/transactions', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const transactions = await transactionsCollection
      .find({})
      .sort({ createdAt: -1 })
      .toArray();

    res.json({ transactions });
  } catch (error) {
    console.error('Admin transactions error:', error);
    res.status(500).json({ message: 'Failed to load transactions' });
  }
});

/* ---------- Coupons ---------- */

app.post('/api/coupons/validate', requireAuth, requireRole('customer'), async (req, res) => {
  try {
    const body = req.body || {};
    const code = String(body.code || '').trim().toUpperCase();
    const rawSubtotal = Number(body.subtotal);

    if (!code) {
      return res.status(400).json({ message: 'Enter a coupon code first.' });
    }

    if (!Number.isFinite(rawSubtotal) || rawSubtotal <= 0) {
      return res
        .status(400)
        .json({ message: 'Add items to your cart before applying a coupon.' });
    }

    const coupon = await couponsCollection.findOne({ code, active: true });

    if (!coupon) {
      return res
        .status(400)
        .json({ message: 'Invalid coupon code. Please check and try again.' });
    }

    const subtotal = roundMoney(rawSubtotal);
    const { discount, error } = evaluateCoupon(coupon, subtotal);

    if (error) {
      return res.status(400).json({ message: error });
    }

    res.json({
      message: `${coupon.code} applied successfully.`,
      coupon: toPublicCoupon(coupon, discount),
    });
  } catch (error) {
    console.error('Validate coupon error:', error);
    res.status(500).json({ message: 'Failed to validate coupon' });
  }
});

/* ---------- SSLCommerz helpers + shared payment finalisation ---------- */

const sslcommerzMode = () => (SSLCOMMERZ_IS_LIVE ? 'live' : 'sandbox');

const normalizePaymentText = (value) => String(value ?? '').trim();

// Splits the free-text delivery address into the billing fields SSLCommerz asks
// for. City / postcode are only used on the gateway's billing summary screen.
const splitDeliveryAddress = (deliveryAddress) => {
  const clean = normalizePaymentText(deliveryAddress).replace(/\s+/g, ' ');
  const parts = clean
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  const postcodeMatch = clean.match(/\b\d{4,6}\b/);
  const lastPart =
    parts.length > 1
      ? parts[parts.length - 1].replace(/\b\d{4,6}\b/, '').trim()
      : '';
  const city = (lastPart || 'Dhaka').slice(0, 50);

  return {
    address: clean.slice(0, 200) || 'N/A',
    city,
    state: city,
    postcode: postcodeMatch ? postcodeMatch[0] : '1000',
    country: 'Bangladesh',
  };
};

// Small wrapper around fetch that never throws and never logs the URL (the
// validation URL contains the store password).
const callSslCommerz = async (url, options = {}) => {
  try {
    const response = await fetch(url, {
      ...options,
      signal: AbortSignal.timeout(SSLCOMMERZ_TIMEOUT_MS),
    });
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { reachable: true, ok: response.ok, status: response.status, data };
  } catch (error) {
    console.error('SSLCommerz request failed:', error?.name || 'Error');
    return { reachable: false, ok: false, status: 0, data: null };
  }
};

const isSslCommerzGatewayUrl = (value) => {
  try {
    const url = new URL(String(value || ''));
    return (
      url.protocol === 'https:' &&
      (url.hostname === 'sslcommerz.com' || url.hostname.endsWith('.sslcommerz.com'))
    );
  } catch {
    return false;
  }
};

// Creates a hosted-checkout session on SSLCommerz and returns its page URL
const createSslCommerzSession = async ({ order, email, itemCount, apiBase }) => {
  const address = splitDeliveryAddress(order.deliveryAddress);
  const productName = `GreenBasket groceries (${itemCount} ${
    itemCount === 1 ? 'item' : 'items'
  })`;
  const amount = roundMoney(order.totalAmount).toFixed(2);

  const fields = {
    store_id: SSLCOMMERZ_STORE_ID,
    store_passwd: SSLCOMMERZ_STORE_PASS,
    total_amount: amount,
    currency: SSLCOMMERZ_CURRENCY,
    tran_id: order.transactionId,
    success_url: `${apiBase}/api/payments/success`,
    fail_url: `${apiBase}/api/payments/fail`,
    cancel_url: `${apiBase}/api/payments/cancel`,
    ipn_url: `${apiBase}/api/payments/ipn`,
    shipping_method: 'Courier',
    num_of_item: String(itemCount),
    product_name: productName,
    product_category: 'Groceries',
    product_profile: 'general',
    cus_name: order.customerName.slice(0, 100),
    cus_email: email || 'customer@greenbasket.local',
    cus_add1: address.address,
    cus_city: address.city,
    cus_state: address.state,
    cus_postcode: address.postcode,
    cus_country: address.country,
    cus_phone: order.contactNumber.slice(0, 20),
    ship_name: order.customerName.slice(0, 100),
    ship_add1: address.address,
    ship_city: address.city,
    ship_state: address.state,
    ship_postcode: address.postcode,
    ship_country: address.country,
    emi_option: '0',
    product_amount: amount,
    discount_amount: '0',
    convenience_fee: '0',
  };

  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    form.append(key, value ?? '');
  }

  const result = await callSslCommerz(SSLCOMMERZ_INIT_URL, {
    method: 'POST',
    body: form,
  });

  if (!result.reachable) {
    return { ok: false, retryable: true };
  }

  const data = result.data;
  const gatewayPageUrl = normalizePaymentText(data?.GatewayPageURL);
  const gatewayStatus = normalizePaymentText(data?.status).toUpperCase();

  if (
    gatewayStatus !== 'SUCCESS' ||
    !gatewayPageUrl ||
    !isSslCommerzGatewayUrl(gatewayPageUrl)
  ) {
    // Log only the gateway's own status fields, never the credentials
    console.error('SSLCommerz session failed:', {
      httpStatus: result.status,
      status: data?.status || null,
      reason: data?.failedreason || null,
    });
    return { ok: false, retryable: false };
  }

  return { ok: true, gatewayPageUrl };
};

// Asks SSLCommerz to validate the payment (val_id) and checks that the
// validated transaction id, amount and currency match the stored order.
const validateSslCommerzPayment = async ({ valId, order }) => {
  const id = normalizePaymentText(valId);

  if (!id) {
    return {
      outcome: 'invalid',
      reason: 'Missing validation id (val_id)',
      gateway: {},
      retryable: false,
    };
  }

  const url = new URL(SSLCOMMERZ_VALIDATE_URL);
  url.searchParams.set('val_id', id);
  url.searchParams.set('store_id', SSLCOMMERZ_STORE_ID);
  url.searchParams.set('store_passwd', SSLCOMMERZ_STORE_PASS);
  url.searchParams.set('format', 'json');
  url.searchParams.set('v', '1');

  const result = await callSslCommerz(url.toString(), { method: 'GET' });

  if (!result.reachable || !result.data || result.status >= 500) {
    return {
      outcome: 'retry',
      reason: 'Could not reach the SSLCommerz validation service',
      retryable: true,
    };
  }

  const data = result.data;
  const status = normalizePaymentText(data.status).toUpperCase();
  const tranId = normalizePaymentText(data.tran_id);
  const validatedAmount = Number(data.amount);
  const validatedCurrency = normalizePaymentText(
    data.currency || SSLCOMMERZ_CURRENCY
  ).toUpperCase();
  const expectedCurrency = normalizePaymentText(
    order.currency || SSLCOMMERZ_CURRENCY
  ).toUpperCase();

  const gateway = {
    valId: normalizePaymentText(data.val_id || id),
    validationStatus: status || 'UNKNOWN',
    validatedAt: new Date(),
    amount: Number.isFinite(validatedAmount) ? roundMoney(validatedAmount) : null,
    currency: validatedCurrency,
  };

  if (status !== 'VALID' && status !== 'VALIDATED') {
    return {
      outcome: 'invalid',
      reason: `Gateway rejected validation (${status || 'UNKNOWN'})`,
      gateway,
      retryable: false,
    };
  }

  if (tranId !== order.transactionId) {
    return {
      outcome: 'invalid',
      reason: 'Validated transaction id does not match this order',
      gateway,
      retryable: false,
    };
  }

  if (
    !Number.isFinite(validatedAmount) ||
    Math.abs(validatedAmount - roundMoney(order.totalAmount)) > 0.01
  ) {
    return {
      outcome: 'invalid',
      reason: 'Validated amount does not match the order total',
      gateway,
      retryable: false,
    };
  }

  if (validatedCurrency !== expectedCurrency) {
    return {
      outcome: 'invalid',
      reason: 'Validated currency does not match the order currency',
      gateway,
      retryable: false,
    };
  }

  return {
    outcome: 'valid',
    gateway: {
      ...gateway,
      bankTranId: normalizePaymentText(data.bank_tran_id),
      cardType: normalizePaymentText(data.card_type),
      cardBrand: normalizePaymentText(data.card_brand || data.card_type),
      cardIssuer: normalizePaymentText(data.card_issuer),
      riskLevel:
        data.risk_level != null && data.risk_level !== ''
          ? Number(data.risk_level)
          : null,
      riskTitle: normalizePaymentText(data.risk_title),
      storeAmount:
        data.store_amount != null && data.store_amount !== ''
          ? Number(data.store_amount)
          : null,
      tranDate: normalizePaymentText(data.tran_date),
    },
  };
};

// Looks up the real transaction state at SSLCommerz by our transaction id
// (merchantTransIDvalidationAPI). Never logs the URL because it contains the
// store password. Returns { reachable, gatewayStatus, paid, valId, ... }.
const querySslCommerzTransaction = async (tranId) => {
  const txn = normalizePaymentText(tranId);

  if (!txn) {
    return { reachable: true, gatewayStatus: 'UNKNOWN', paid: false, valId: '' };
  }

  const url = new URL(SSLCOMMERZ_QUERY_URL);
  url.searchParams.set('tran_id', txn);
  url.searchParams.set('store_id', SSLCOMMERZ_STORE_ID);
  url.searchParams.set('store_passwd', SSLCOMMERZ_STORE_PASS);
  url.searchParams.set('format', 'json');
  url.searchParams.set('v', '1');

  const result = await callSslCommerz(url.toString(), { method: 'GET' });

  if (!result.reachable || !result.data || result.status >= 500) {
    return { reachable: false, gatewayStatus: '', paid: false, valId: '' };
  }

  const data = result.data;
  const gatewayStatus = normalizePaymentText(data.status).toUpperCase();

  return {
    reachable: true,
    gatewayStatus: gatewayStatus || 'UNKNOWN',
    paid: gatewayStatus === 'VALID' || gatewayStatus === 'VALIDATED',
    failed: gatewayStatus === 'FAILED' || gatewayStatus === 'FAIL',
    cancelled:
      gatewayStatus === 'CANCELLED' ||
      gatewayStatus === 'CANCELED' ||
      gatewayStatus === 'EXPIRED',
    notFound: gatewayStatus === 'NO_TRANSACTION_FOUND',
    valId: normalizePaymentText(data.val_id),
    amount:
      data.amount != null && data.amount !== '' && Number.isFinite(Number(data.amount))
        ? roundMoney(Number(data.amount))
        : null,
    currency: normalizePaymentText(data.currency || SSLCOMMERZ_CURRENCY).toUpperCase(),
    bankTranId: normalizePaymentText(data.bank_tran_id),
    cardType: normalizePaymentText(data.card_type),
    cardBrand: normalizePaymentText(data.card_brand || data.card_type),
    cardIssuer: normalizePaymentText(data.card_issuer),
    riskLevel:
      data.risk_level != null && data.risk_level !== ''
        ? Number(data.risk_level)
        : null,
    riskTitle: normalizePaymentText(data.risk_title),
    storeAmount:
      data.store_amount != null && data.store_amount !== ''
        ? Number(data.store_amount)
        : null,
    tranDate: normalizePaymentText(data.tran_date),
  };
};

// Moves a pending order + its transaction to their final payment state.
// - success is verified against SSLCommerz before it gets here, so it may be
//   applied while the order is pending OR after an earlier fail/cancel (if the
//   shopper really did pay, the validated payment always wins). Once Paid, an
//   order is never downgraded.
// - fail / cancel only apply while paymentOutcome is still 'pending'.
// The atomic filters mean repeated or concurrent callbacks/IPNs are idempotent
// and a coupon is only counted once.
const finalizePaymentOutcome = async ({
  orderId,
  txn,
  outcome,
  gateway = {},
  cancelReason,
}) => {
  const id = String(orderId || '').trim();
  const transactionId = normalizePaymentText(txn);

  if (!OBJECT_ID_PATTERN.test(id) || !transactionId) {
    return { order: null, changed: false };
  }

  const existing = await ordersCollection.findOne({
    _id: new ObjectId(id),
    transactionId,
  });

  if (!existing) {
    return { order: null, changed: false };
  }

  const alreadyPaid =
    existing.paymentStatus === 'Paid' && existing.paymentOutcome === 'success';

  if (outcome === 'success') {
    if (alreadyPaid) {
      // Already paid: report the stored state, never overwrite it
      return { order: existing, changed: false };
    }
  } else if (existing.paymentOutcome !== 'pending') {
    // Already finalised as paid/failed/cancelled: never downgrade it
    return { order: existing, changed: false };
  }

  const now = new Date();
  const outcomeCopy = {
    success: {
      order: {
        status: 'Confirmed',
        paymentStatus: 'Paid',
        paymentOutcome: 'success',
        paidAt: now,
        cancelledAt: null,
        cancelReason: null,
        updatedAt: now,
      },
      transaction: {
        paymentStatus: 'Paid',
        paymentOutcome: 'success',
        paidAt: now,
        updatedAt: now,
      },
    },
    fail: {
      order: {
        status: 'Cancelled',
        paymentStatus: 'Failed',
        paymentOutcome: 'fail',
        cancelledAt: now,
        cancelReason: cancelReason || 'Payment failed',
        updatedAt: now,
      },
      transaction: {
        paymentStatus: 'Failed',
        paymentOutcome: 'fail',
        updatedAt: now,
      },
    },
    cancel: {
      order: {
        status: 'Cancelled',
        paymentStatus: 'Unpaid',
        paymentOutcome: 'cancel',
        cancelledAt: now,
        cancelReason: cancelReason || 'Payment cancelled',
        updatedAt: now,
      },
      transaction: {
        paymentStatus: 'Unpaid',
        paymentOutcome: 'cancel',
        updatedAt: now,
      },
    },
  }[outcome];

  if (!outcomeCopy) {
    return { order: existing, changed: false };
  }

  const paymentGateway = {
    ...(existing.paymentGateway || {}),
    ...gateway,
    finalizedAt: now,
  };

  if (outcome === 'success') {
    // Drop stale failure markers left over from an earlier rejected callback
    delete paymentGateway.callbackStatus;
    delete paymentGateway.gatewayMessage;
    delete paymentGateway.lastGatewayStatus;
    delete paymentGateway.pendingValId;
    delete paymentGateway.validationReason;
  }

  const filter = {
    _id: existing._id,
    transactionId,
    ...(outcome === 'success'
      ? { paymentStatus: { $ne: 'Paid' } }
      : { paymentOutcome: 'pending' }),
  };

  const updatedOrder = unwrapFindOneAndUpdate(
    await ordersCollection.findOneAndUpdate(
      filter,
      {
        $set: {
          ...outcomeCopy.order,
          paymentGateway,
        },
      },
      { returnDocument: 'after' }
    )
  );

  if (!updatedOrder) {
    const latest = await ordersCollection.findOne({
      _id: existing._id,
      transactionId,
    });
    return { order: latest, changed: false };
  }

  await transactionsCollection.updateOne(
    { transactionId, orderId: id },
    {
      $set: {
        ...outcomeCopy.transaction,
        paymentGateway,
      },
    }
  );

  let finalOrder = updatedOrder;

  // Everything below runs only for the single update that moved the order to
  // Paid (changed === true above), so each side effect happens exactly once.
  if (outcome === 'success') {
    // Online orders take their stock now. If another shopper bought the last
    // units while this payment was pending, the shortage is recorded on the
    // paid order (stockIssue) instead of failing the confirmed payment.
    try {
      finalOrder = await reserveStockOnOnlinePaymentSuccess(updatedOrder, now);
    } catch (error) {
      console.error('Online payment stock deduction error:', error);
      finalOrder =
        unwrapFindOneAndUpdate(
          await ordersCollection
            .findOneAndUpdate(
              { _id: updatedOrder._id, stockDeductedAt: null },
              {
                $set: {
                  stockIssue: true,
                  stockIssueAt: now,
                  stockIssueReason:
                    'Stock deduction failed while confirming the payment.',
                  updatedAt: now,
                },
              },
              { returnDocument: 'after' }
            )
            .catch(() => null)
        ) || updatedOrder;
    }

    // A successful payment consumes one use of the coupon (counted once).
    if (finalOrder?.couponCode) {
      try {
        await countCouponUsageForOrder(
          finalOrder._id.toString(),
          finalOrder.couponCode,
          now
        );
      } catch (error) {
        console.error('Coupon usage update error:', error);
      }
    }

    // The confirmed order empties the saved cart on the server as well.
    if (finalOrder?.userId) {
      await clearCartForUser(finalOrder.userId, now).catch((error) =>
        console.error('Cart clear error:', error)
      );
    }
  }

  return { order: finalOrder, changed: true };
};

const findOrderByTransactionId = async (transactionId) => {
  const txn = normalizePaymentText(transactionId);
  if (!txn) return null;
  return ordersCollection.findOne({
    transactionId: txn,
    paymentMethod: 'SSLCommerz',
  });
};

const buildResultUrl = (status, orderId = '', txn = '') =>
  `${CLIENT_URL}/dashboard/customer/checkout/result?status=${encodeURIComponent(status)}&orderId=${encodeURIComponent(orderId)}&txn=${encodeURIComponent(txn)}`;

// SSLCommerz can send fields in the POST body (success / fail / cancel / IPN)
// or in the query string (GET status lookups)
const readCallbackFields = (req) => ({
  ...(req.query && typeof req.query === 'object' ? req.query : {}),
  ...(req.body && typeof req.body === 'object' ? req.body : {}),
});

// Validates a successful payment with SSLCommerz and finalises the order.
// Shared by the browser success callback and the IPN listener so both paths
// run the exact same checks.
const resolveSslCommerzSuccess = async ({ order, valId, source }) => {
  const orderId = order._id.toString();
  const txn = order.transactionId;

  if (order.paymentStatus === 'Paid' && order.paymentOutcome === 'success') {
    return {
      outcome: 'success',
      orderId,
      txn,
      alreadyFinalized: true,
    };
  }

  const validation = await validateSslCommerzPayment({ valId, order });

  if (validation.outcome === 'retry') {
    // Validation service unreachable: keep the order pending so the IPN or a
    // later callback can still finish it. Remember the val_id for reference.
    const now = new Date();
    try {
      await ordersCollection.updateOne(
        { _id: order._id, paymentOutcome: 'pending' },
        {
          $set: {
            'paymentGateway.pendingValId': normalizePaymentText(valId),
            'paymentGateway.lastCallbackAt': now,
            'paymentGateway.validationSource': source,
            updatedAt: now,
          },
        }
      );
      await transactionsCollection.updateOne(
        { transactionId: txn, orderId },
        {
          $set: {
            'paymentGateway.pendingValId': normalizePaymentText(valId),
            'paymentGateway.lastCallbackAt': now,
            updatedAt: now,
          },
        }
      );
    } catch (error) {
      console.error('Saving pending payment callback failed:', error);
    }

    return {
      outcome: 'pending',
      retryable: true,
      reason: validation.reason,
      orderId,
      txn,
    };
  }

  if (validation.outcome === 'valid') {
    const { order: finalized } = await finalizePaymentOutcome({
      orderId,
      txn,
      outcome: 'success',
      gateway: { ...validation.gateway, validationSource: source },
    });

    return {
      outcome: finalized?.paymentOutcome || 'fail',
      orderId,
      txn,
    };
  }

  // Validation failed: forged callback, declined transaction, or a mismatched
  // transaction id / amount / currency. The order is cancelled as Failed.
  const { order: finalized } = await finalizePaymentOutcome({
    orderId,
    txn,
    outcome: 'fail',
    gateway: {
      ...(validation.gateway || {}),
      validationSource: source,
      validationReason: validation.reason,
    },
    cancelReason: 'Payment validation failed',
  });

  return {
    outcome: finalized?.paymentOutcome || 'fail',
    orderId,
    txn,
    reason: validation.reason,
  };
};

const pickLookupGatewayDetails = (lookup) => ({
  bankTranId: lookup.bankTranId || '',
  cardType: lookup.cardType || '',
  cardBrand: lookup.cardBrand || '',
  cardIssuer: lookup.cardIssuer || '',
  riskLevel: lookup.riskLevel ?? null,
  riskTitle: lookup.riskTitle || '',
  storeAmount: lookup.storeAmount ?? null,
  tranDate: lookup.tranDate || '',
});

// Reconciles a pending SSLCommerz order with the real gateway state. Only a
// gateway-confirmed VALID/VALIDATED transaction (checked again through the
// validator API) can mark the order Paid, so polling or calling this can never
// be used to bypass payment. Anything else leaves the order as it is and
// reports the gateway status to the caller.
const syncSslCommerzPayment = async (
  order,
  { source = 'gateway-sync', recordCheck = false } = {}
) => {
  const orderId = order._id.toString();
  const txn = order.transactionId;

  if (order.paymentStatus === 'Paid' && order.paymentOutcome === 'success') {
    return {
      outcome: 'success',
      orderId,
      txn,
      gatewayStatus: 'VALID',
      alreadyPaid: true,
    };
  }

  const lookup = await querySslCommerzTransaction(txn);

  if (!lookup.reachable) {
    return { outcome: 'retry', retryable: true, orderId, txn, gatewayStatus: '' };
  }

  const gatewayStatus = lookup.gatewayStatus || 'UNKNOWN';

  if (lookup.paid) {
    const valId = lookup.valId || order.paymentGateway?.pendingValId || '';
    const amountMismatch =
      lookup.amount != null &&
      Math.abs(lookup.amount - roundMoney(order.totalAmount)) > 0.01;
    const currencyMismatch =
      Boolean(lookup.currency) &&
      normalizePaymentText(order.currency || SSLCOMMERZ_CURRENCY).toUpperCase() !==
        lookup.currency;

    if (amountMismatch || currencyMismatch || !valId) {
      const reason = !valId
        ? 'Missing validation id (val_id)'
        : amountMismatch
          ? 'Gateway transaction amount does not match the order total'
          : 'Gateway transaction currency does not match the order currency';
      const { order: finalized } = await finalizePaymentOutcome({
        orderId,
        txn,
        outcome: 'fail',
        gateway: {
          ...pickLookupGatewayDetails(lookup),
          validationSource: source,
          validationReason: reason,
        },
        cancelReason: 'Payment validation failed',
      });
      return {
        outcome: finalized?.paymentOutcome || 'fail',
        orderId,
        txn,
        gatewayStatus,
        reason,
      };
    }

    const result = await resolveSslCommerzSuccess({ order, valId, source });
    return { ...result, gatewayStatus };
  }

  // Gateway says the payment is not completed: keep the order unchanged. On
  // callback / IPN paths remember when we checked and what the gateway said.
  if (recordCheck) {
    const now = new Date();
    const checkFields = {
      'paymentGateway.lastCheckedAt': now,
      'paymentGateway.lastGatewayStatus': gatewayStatus,
    };
    await ordersCollection
      .updateOne(
        { _id: order._id, paymentStatus: { $ne: 'Paid' } },
        { $set: checkFields }
      )
      .catch(() => {});
    await transactionsCollection
      .updateOne(
        { transactionId: txn, orderId, paymentStatus: { $ne: 'Paid' } },
        { $set: checkFields }
      )
      .catch(() => {});
  }

  return {
    outcome: 'not_paid',
    orderId,
    txn,
    gatewayStatus,
    lookupFailed: Boolean(lookup.failed),
    lookupCancelled: Boolean(lookup.cancelled),
    lookupNotFound: Boolean(lookup.notFound),
  };
};

/* ---------- Checkout + payments (SSLCommerz hosted checkout + Cash on Delivery) ---------- */

app.get('/api/payments/config', (req, res) => {
  res.json({
    sslcommerz: {
      enabled: SSLCOMMERZ_CONFIGURED,
      live: SSLCOMMERZ_IS_LIVE,
      mode: sslcommerzMode(),
      currency: SSLCOMMERZ_CURRENCY,
    },
  });
});

app.post('/api/payments/initiate', requireAuth, requireRole('customer'), async (req, res) => {
  try {
    const body = req.body || {};
    // The customer is taken from the verified JWT session, never from the body.
    const user = req.authUser;

    const customerName = String(body.customerName || '').trim();
    if (customerName.length < 2 || customerName.length > 80) {
      return res
        .status(400)
        .json({ message: 'Please enter the customer name (2–80 characters).' });
    }

    const contactNumber = String(body.contactNumber || '').trim();
    if (!PHONE_PATTERN.test(contactNumber)) {
      return res
        .status(400)
        .json({ message: 'Please enter a valid contact number.' });
    }

    const deliveryAddress = String(body.deliveryAddress || '').trim();
    if (deliveryAddress.length < 5 || deliveryAddress.length > 300) {
      return res.status(400).json({
        message: 'Please enter a complete delivery address (5–300 characters).',
      });
    }

    // Online payment is SSLCommerz only; the other supported method is Cash on
    // Delivery. Anything else (including retired gateways) is rejected.
    const paymentMethod = String(body.paymentMethod || '').trim();
    if (!PAYMENT_METHODS.includes(paymentMethod)) {
      return res
        .status(400)
        .json({ message: 'Please choose a valid payment method.' });
    }

    const isCashOnDelivery = paymentMethod === 'Cash on Delivery';

    if (!isCashOnDelivery && !SSLCOMMERZ_CONFIGURED) {
      return res.status(503).json({
        message:
          'Online payment is not available right now. Please choose Cash on Delivery.',
      });
    }

    const rawItems = Array.isArray(body.items) ? body.items : [];

    if (rawItems.length === 0) {
      return res.status(400).json({
        message: 'Your cart is empty. Add some fresh products before checking out.',
      });
    }

    if (rawItems.length > 60) {
      return res.status(400).json({
        message: 'Your cart has too many different items for a single order.',
      });
    }

    // Merge duplicate rows so the same stock is never counted twice
    const quantityByProduct = new Map();

    for (const rawItem of rawItems) {
      const productId = String(rawItem?.productId || '').trim();
      const quantity = Number(rawItem?.quantity);

      if (
        !OBJECT_ID_PATTERN.test(productId) ||
        !Number.isInteger(quantity) ||
        quantity < 1 ||
        quantity > 99
      ) {
        return res.status(400).json({
          message:
            'Your cart contains an invalid item. Please refresh your cart and try again.',
        });
      }

      quantityByProduct.set(
        productId,
        (quantityByProduct.get(productId) || 0) + quantity
      );
    }

    // Prices, stock and store details always come from the database, never the browser
    const products = await productCollection
      .find({
        _id: { $in: [...quantityByProduct.keys()].map((id) => new ObjectId(id)) },
      })
      .toArray();
    const productsById = new Map(
      products.map((product) => [product._id.toString(), product])
    );
    const inactiveStoreIds = new Set(await getInactiveStoreIds());

    const orderItems = [];

    for (const [productId, quantity] of quantityByProduct.entries()) {
      const product = productsById.get(productId);

      if (!product) {
        return res.status(400).json({
          message:
            'One or more products in your cart are no longer available. Please review your cart.',
        });
      }

      if (inactiveStoreIds.has(product.storeId)) {
        return res.status(400).json({
          message: `${product.name} is no longer available because its store is inactive. Please remove it from your cart.`,
        });
      }

      const stock = Number(product.stock) || 0;

      if (quantity > stock) {
        return res.status(400).json({
          message:
            stock > 0
              ? `Only ${stock} left in stock for ${product.name}. Please update your cart quantity.`
              : `${product.name} is out of stock. Please remove it from your cart.`,
        });
      }

      const price = roundMoney(getFinalPrice(product));

      orderItems.push({
        productId,
        name: product.name,
        image: product.image || '',
        price,
        quantity,
        unit: product.unit || 'each',
        storeId: product.storeId || 'store_greenbasket',
        storeName: product.storeName || 'GreenBasket Store',
        lineTotal: roundMoney(price * quantity),
      });
    }

    const subtotal = roundMoney(
      orderItems.reduce((sum, item) => sum + item.lineTotal, 0)
    );
    const deliveryFee = calculateDeliveryFee(subtotal);

    let coupon = null;
    let discountAmount = 0;
    const couponCode = String(body.couponCode || '').trim().toUpperCase();

    if (couponCode) {
      coupon = await couponsCollection.findOne({ code: couponCode, active: true });

      if (!coupon) {
        return res.status(400).json({
          message: 'Invalid coupon code. Please remove it and try again.',
        });
      }

      const { discount, error } = evaluateCoupon(coupon, subtotal);

      if (error) {
        return res.status(400).json({ message: error });
      }

      discountAmount = discount;
    }

    const totalAmount = roundMoney(
      Math.max(subtotal + deliveryFee - discountAmount, 0)
    );
    const storeIds = [...new Set(orderItems.map((item) => item.storeId))];
    const primaryItem = orderItems[0];
    const now = new Date();
    const transactionId = makeTransactionId();
    const itemCount = orderItems.reduce((sum, item) => sum + item.quantity, 0);
    const apiBase = (
      process.env.API_BASE_URL || `${req.protocol}://${req.get('host')}`
    ).replace(/\/+$/, '');
    const currency = SSLCOMMERZ_CURRENCY;

    // Gateway details stored on the order/transaction (never the store password)
    const paymentGateway = {
      provider: 'SSLCommerz',
      mode: sslcommerzMode(),
      amount: totalAmount,
      currency,
      initiatedAt: now,
    };

    // Start the hosted SSLCommerz session BEFORE saving anything, so a gateway
    // outage leaves no orphan order behind and the customer's cart stays intact.
    let gatewaySession = null;

    if (!isCashOnDelivery) {
      gatewaySession = await createSslCommerzSession({
        order: {
          transactionId,
          customerName,
          contactNumber,
          deliveryAddress,
          totalAmount,
        },
        email: user.email || '',
        itemCount,
        apiBase,
      });

      if (!gatewaySession.ok) {
        return res.status(gatewaySession.retryable ? 503 : 502).json({
          message:
            'The payment gateway could not start your payment. Please try again or choose Cash on Delivery.',
        });
      }

      paymentGateway.gatewayPageUrl = gatewaySession.gatewayPageUrl;
    }

    const orderNumber = await getNextOrderNumber();
    const orderUserId = user._id.toString();

    // Cash on Delivery orders reserve stock right away, before the order is
    // saved. Online orders reserve stock only after SSLCommerz confirms the
    // payment (see finalizePaymentOutcome), so an abandoned payment never holds
    // stock and can never oversell elsewhere.
    let codReservation = null;

    if (isCashOnDelivery) {
      codReservation = await reserveStockForOrder(orderItems, now);

      if (!codReservation.ok) {
        const failedItem = codReservation.item || {};
        const available = toStockNumber(codReservation.available);

        return res.status(400).json({
          message:
            codReservation.reason === 'not_found'
              ? `${failedItem.name || 'One of the products'} is no longer available. Please review your cart.`
              : available > 0
                ? `Only ${available} left in stock for ${failedItem.name || 'a product'}. Please update your cart quantity.`
                : `${failedItem.name || 'A product'} is out of stock. Please remove it from your cart.`,
        });
      }
    }

    // One order per checkout, even when the cart spans several stores
    const orderDoc = {
      orderNumber,
      userId: orderUserId,
      customerName,
      customerEmail: user.email || '',
      contactNumber,
      deliveryAddress,
      storeId: primaryItem.storeId,
      storeName: primaryItem.storeName,
      storeIds,
      items: orderItems,
      subtotal,
      deliveryFee,
      discountAmount,
      couponCode: coupon ? coupon.code : null,
      totalAmount,
      currency,
      paymentMethod,
      paymentStatus: 'Unpaid',
      // Cash on Delivery has no gateway step, so it is finalised right away
      paymentOutcome: isCashOnDelivery ? 'success' : 'pending',
      paymentGateway: isCashOnDelivery ? null : paymentGateway,
      transactionId,
      paidAt: null,
      cancelledAt: null,
      cancelReason: null,
      // Stock & coupon reconciliation flags (see restoreOrderStock / releaseCouponUsageForOrder)
      stockDeductedAt: isCashOnDelivery ? now : null,
      stockRestoredAt: null,
      stockIssue: false,
      stockIssueAt: null,
      stockIssueReason: '',
      couponUsageCounted: false,
      couponUsageCountedAt: null,
      couponUsageReleasedAt: null,
      status: 'Pending',
      createdAt: now,
      updatedAt: now,
      isSample: false,
    };

    let orderResult;

    try {
      orderResult = await ordersCollection.insertOne(orderDoc);
    } catch (error) {
      // The order was not saved, so give back any stock reserved for it
      if (codReservation) {
        await releaseReservedStock(codReservation.reserved);
      }
      throw error;
    }

    const orderId = orderResult.insertedId.toString();

    try {
      await transactionsCollection.insertOne({
        transactionId,
        orderId,
        orderNumber,
        userId: orderUserId,
        customerName,
        customerEmail: user.email || '',
        storeId: primaryItem.storeId,
        storeName: primaryItem.storeName,
        amount: totalAmount,
        currency,
        paymentMethod,
        gateway: paymentMethod,
        paymentStatus: isCashOnDelivery ? 'Unpaid' : 'Pending',
        paymentOutcome: orderDoc.paymentOutcome,
        paymentGateway: orderDoc.paymentGateway,
        createdAt: now,
        updatedAt: now,
        paidAt: null,
        isSample: false,
      });
    } catch (error) {
      // No transaction row means the order can't be tracked, so roll it back
      // together with any stock it had reserved.
      console.error('Transaction insert error:', error);
      await ordersCollection
        .deleteOne({ _id: orderResult.insertedId })
        .catch(() => {});
      if (codReservation) {
        await releaseReservedStock(codReservation.reserved);
      }
      return res
        .status(500)
        .json({ message: 'Failed to place your order. Please try again.' });
    }

    // Cash on Delivery is finalised right away: record the stock movements,
    // count the coupon once, and clear the saved cart on the server.
    // Online payments do all three only after SSLCommerz validation succeeds.
    if (isCashOnDelivery) {
      await logReservedStockMovements(codReservation.reserved, {
        orderId,
        orderNumber,
        actorId: orderUserId,
        actorRole: 'customer',
        note: 'Stock reserved for Cash on Delivery order',
        now,
      }).catch((error) => console.error('Stock movement log error:', error));

      if (coupon) {
        try {
          await countCouponUsageForOrder(orderId, coupon.code, now);
        } catch (error) {
          console.error('Coupon usage update error:', error);
        }
      }

      await clearCartForUser(orderUserId, now).catch((error) =>
        console.error('Cart clear error:', error)
      );
    }

    const redirectUrl = isCashOnDelivery
      ? `${buildResultUrl('success', orderId, transactionId)}&method=cod`
      : gatewaySession.gatewayPageUrl;

    res.status(201).json({
      message: isCashOnDelivery
        ? 'Order placed successfully. Pay in cash when it arrives.'
        : 'Order created. Redirecting to the secure SSLCommerz payment page.',
      orderId,
      orderNumber,
      transactionId,
      redirectUrl,
      paymentMethod,
      paymentStatus: 'Unpaid',
      paymentOutcome: orderDoc.paymentOutcome,
      subtotal,
      deliveryFee,
      discountAmount,
      totalAmount,
    });
  } catch (error) {
    console.error('Initiate payment error:', error);
    res.status(500).json({ message: 'Failed to place your order. Please try again.' });
  }
});

// SSLCommerz browser callbacks (POST, form-urlencoded). Each one redirects the
// shopper back to the frontend result page, which reads the saved order state.
const handleSslCommerzSuccess = async (req, res) => {
  const fields = readCallbackFields(req);
  const txn = normalizePaymentText(fields.tran_id || fields.txn);
  const valId = normalizePaymentText(fields.val_id);

  try {
    const order = await findOrderByTransactionId(txn);

    if (!order) {
      return res.redirect(303, buildResultUrl('fail'));
    }

    const result = await resolveSslCommerzSuccess({
      order,
      valId,
      source: 'success-callback',
    });

    return res.redirect(
      303,
      buildResultUrl(result.outcome, result.orderId, result.txn)
    );
  } catch (error) {
    console.error('SSLCommerz success callback error:', error);

    try {
      const order = await findOrderByTransactionId(txn);
      if (order) {
        return res.redirect(
          303,
          buildResultUrl(
            order.paymentOutcome || 'pending',
            order._id.toString(),
            order.transactionId
          )
        );
      }
    } catch {
      // fall through to the generic failure redirect
    }

    return res.redirect(303, buildResultUrl('fail'));
  }
};

// fail_url / cancel_url. Before changing anything the handler checks the real
// transaction state at SSLCommerz:
// - if the gateway says the payment was actually made, it validates and
//   resolves the order as a success instead;
// - if the gateway cannot be reached, the order stays pending (IPN or the
//   result page's status refresh will finish it) so an unverified call can
//   never cancel a payment that is still settling;
// - only when the gateway confirms no payment was made is the callback's
//   fail / cancel outcome applied, and only to a still-pending order.
const handleSslCommerzOutcomeCallback = (outcome) => async (req, res) => {
  const fields = readCallbackFields(req);
  const txn = normalizePaymentText(fields.tran_id || fields.txn);

  try {
    const order = await findOrderByTransactionId(txn);

    if (!order) {
      return res.redirect(303, buildResultUrl('fail'));
    }

    const orderId = order._id.toString();

    if (order.paymentStatus === 'Paid' && order.paymentOutcome === 'success') {
      return res.redirect(
        303,
        buildResultUrl('success', orderId, order.transactionId)
      );
    }

    const sync = await syncSslCommerzPayment(order, {
      source: `${outcome}-callback`,
      recordCheck: true,
    });

    if (sync.outcome === 'success') {
      return res.redirect(
        303,
        buildResultUrl('success', orderId, order.transactionId)
      );
    }

    if (sync.outcome === 'fail') {
      // The gateway said VALID but validation rejected it; already stored as fail
      return res.redirect(
        303,
        buildResultUrl('fail', orderId, order.transactionId)
      );
    }

    if (sync.outcome !== 'not_paid') {
      // Gateway / validator unreachable: keep the order pending for now
      const latest = await ordersCollection.findOne({ _id: order._id });
      return res.redirect(
        303,
        buildResultUrl(
          latest?.paymentOutcome || 'pending',
          orderId,
          order.transactionId
        )
      );
    }

    const callbackAmount = Number(fields.amount);

    const { order: finalized } = await finalizePaymentOutcome({
      orderId,
      txn: order.transactionId,
      outcome,
      gateway: {
        callbackStatus:
          normalizePaymentText(fields.status).toUpperCase() ||
          sync.gatewayStatus ||
          '',
        gatewayMessage: normalizePaymentText(
          fields.error ||
            fields.failedreason ||
            fields.error_desc ||
            (outcome === 'cancel'
              ? 'Payment cancelled on the SSLCommerz page'
              : 'Payment failed on the SSLCommerz page')
        ),
        amount:
          fields.amount != null &&
          fields.amount !== '' &&
          Number.isFinite(callbackAmount)
            ? roundMoney(callbackAmount)
            : null,
        currency: normalizePaymentText(
          fields.currency || SSLCOMMERZ_CURRENCY
        ).toUpperCase(),
        bankTranId: normalizePaymentText(fields.bank_tran_id),
        gatewayStatus: sync.gatewayStatus || '',
        callbackAt: new Date(),
      },
      cancelReason:
        outcome === 'cancel' ? 'Payment cancelled' : 'Payment failed',
    });

    return res.redirect(
      303,
      buildResultUrl(
        finalized?.paymentOutcome || outcome,
        orderId,
        order.transactionId
      )
    );
  } catch (error) {
    console.error(`SSLCommerz ${outcome} callback error:`, error);
    return res.redirect(303, buildResultUrl('fail'));
  }
};

// Server-to-server IPN. Idempotent: responds "OK" once the notification has
// been handled (or safely ignored), and asks SSLCommerz to retry when the
// validation service is temporarily unreachable. Failure / cancel
// notifications are cross-checked with the gateway state first, and any
// notification carrying a val_id goes through the validator API.
app.post('/api/payments/ipn', async (req, res) => {
  const fields = readCallbackFields(req);
  const txn = normalizePaymentText(fields.tran_id);
  const gatewayStatus = normalizePaymentText(fields.status).toUpperCase();
  const sendOk = () => res.status(200).type('text/plain').send('OK');
  const sendRetry = () => res.status(503).type('text/plain').send('RETRY');

  if (!txn) {
    return sendOk();
  }

  try {
    const order = await findOrderByTransactionId(txn);

    if (!order) {
      console.warn('SSLCommerz IPN for unknown transaction:', txn.slice(0, 64));
      return sendOk();
    }

    if (order.paymentStatus === 'Paid' && order.paymentOutcome === 'success') {
      return sendOk();
    }

    const orderId = order._id.toString();
    const isFailureStatus =
      gatewayStatus === 'FAILED' ||
      gatewayStatus === 'FAIL' ||
      gatewayStatus === 'CANCELLED' ||
      gatewayStatus === 'CANCELED';
    const valId = normalizePaymentText(fields.val_id);

    if (!isFailureStatus && valId) {
      const result = await resolveSslCommerzSuccess({
        order,
        valId,
        source: 'ipn',
      });

      if (result.retryable) {
        return sendRetry();
      }

      return sendOk();
    }

    // Cross-check with the gateway before applying a failure / cancellation or
    // an IPN that carries no val_id.
    const sync = await syncSslCommerzPayment(order, {
      source: 'ipn',
      recordCheck: true,
    });

    if (sync.outcome === 'success' || sync.outcome === 'fail') {
      return sendOk();
    }

    if (sync.outcome !== 'not_paid') {
      // Gateway / validator unreachable: ask SSLCommerz to retry later
      return sendRetry();
    }

    if (gatewayStatus === 'CANCELLED' || gatewayStatus === 'CANCELED') {
      await finalizePaymentOutcome({
        orderId,
        txn,
        outcome: 'cancel',
        gateway: {
          callbackStatus: gatewayStatus,
          gatewayMessage: 'Payment cancelled at gateway',
          gatewayStatus: sync.gatewayStatus || '',
          ipnAt: new Date(),
        },
        cancelReason: 'Payment cancelled',
      });
      return sendOk();
    }

    if (gatewayStatus === 'FAILED' || gatewayStatus === 'FAIL') {
      await finalizePaymentOutcome({
        orderId,
        txn,
        outcome: 'fail',
        gateway: {
          callbackStatus: gatewayStatus,
          gatewayMessage: normalizePaymentText(
            fields.error || fields.failedreason || 'Payment failed at gateway'
          ),
          gatewayStatus: sync.gatewayStatus || '',
          ipnAt: new Date(),
        },
        cancelReason: 'Payment failed',
      });
      return sendOk();
    }

    // Other statuses (for example PENDING) without a val_id: keep the order as
    // it is; the gateway has nothing validated yet.
    return sendOk();
  } catch (error) {
    console.error('SSLCommerz IPN error:', error);
    return sendRetry();
  }
});

// Real-time status reconciliation for the checkout result page. Read-mostly:
// it asks SSLCommerz for the transaction state and only changes the order when
// the gateway confirms a validated payment (the same validator checks as the
// success callback). It can never mark an order paid on its own and is scoped
// to the order's owner.
app.post('/api/payments/reconcile', requireAuth, requireRole('customer'), async (req, res) => {
  try {
    const body = req.body || {};
    const userId = req.authUser._id.toString();
    const orderId = String(body.orderId || '').trim();
    const txn = normalizePaymentText(body.txn || body.transactionId);

    if (!OBJECT_ID_PATTERN.test(orderId) || !txn) {
      return res
        .status(400)
        .json({ message: 'orderId and txn are required.' });
    }

    const order = await ordersCollection.findOne({
      _id: new ObjectId(orderId),
      transactionId: txn,
      userId,
      paymentMethod: 'SSLCommerz',
    });

    if (!order) {
      return res.status(404).json({ message: 'Order not found.' });
    }

    if (order.paymentStatus === 'Paid' && order.paymentOutcome === 'success') {
      return res.json({
        order,
        gatewayStatus: 'VALID',
        checked: false,
      });
    }

    const result = await syncSslCommerzPayment(order, {
      source: 'status-refresh',
    });
    const latest =
      (await ordersCollection.findOne({ _id: order._id })) || order;

    return res.json({
      order: latest,
      gatewayStatus: result.gatewayStatus || '',
      checked: true,
    });
  } catch (error) {
    console.error('Payment reconcile error:', error);
    res.status(500).json({ message: 'Failed to check payment status.' });
  }
});

app.post('/api/payments/success', handleSslCommerzSuccess);
app.post('/api/payments/fail', handleSslCommerzOutcomeCallback('fail'));
app.post('/api/payments/cancel', handleSslCommerzOutcomeCallback('cancel'));

// GET versions are read-only status lookups: they never change payment state,
// they only redirect to the result page with the saved order outcome.
const handlePaymentStatusLookup = async (req, res) => {
  try {
    const txn = normalizePaymentText(req.query.tran_id || req.query.txn);
    const order = await findOrderByTransactionId(txn);

    if (!order) {
      return res.redirect(303, buildResultUrl('fail'));
    }

    return res.redirect(
      303,
      buildResultUrl(
        order.paymentOutcome || 'pending',
        order._id.toString(),
        order.transactionId
      )
    );
  } catch (error) {
    console.error('Payment status lookup error:', error);
    return res.redirect(303, buildResultUrl('fail'));
  }
};

app.get(
  ['/api/payments/success', '/api/payments/fail', '/api/payments/cancel'],
  handlePaymentStatusLookup
);

app.get('/', async (req, res) => {
  res.send('Server is running fine...');
});

try {
  await ensureOrderCounter();
} catch (error) {
  console.error('Order counter check failed:', error);
}

try {
  await ensureStoresSeeded();
} catch (error) {
  console.error('Store catalog check failed:', error);
}

try {
  await ensureCategoriesSeeded();
} catch (error) {
  console.error('Category catalog check failed:', error);
}

try {
  await Promise.all([
    cartsCollection.createIndex({ userId: 1 }, { unique: true }),
    wishlistsCollection.createIndex({ userId: 1 }, { unique: true }),
    stockMovementsCollection.createIndex({ productId: 1, createdAt: -1 }),
    stockMovementsCollection.createIndex({ orderId: 1 }),
    stockMovementsCollection.createIndex({ createdAt: -1 }),
    storeRequestsCollection.createIndex({ status: 1, createdAt: -1 }),
    storeRequestsCollection.createIndex({ requestedByUserId: 1, createdAt: -1 }),
    storeRequestsCollection.createIndex({ targetStoreId: 1, status: 1 }),
    notificationsCollection.createIndex({ audience: 1, createdAt: -1 }),
    notificationsCollection.createIndex({ recipientUserId: 1, createdAt: -1 }),
  ]);
} catch (error) {
  console.error('Shopper storage index check failed:', error);
}

app.listen(port, () => {
  console.log(`Server is running on port ${port}`);
});

export default app;