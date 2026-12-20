import express from 'express'
import cors from 'cors'
import 'dotenv/config'
import { randomBytes } from 'node:crypto';
import { MongoClient, ObjectId } from 'mongodb';

const app = express();
app.use(cors());
app.use(express.json());

const port = process.env.PORT || 5000;
const CLIENT_URL = (process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/+$/, '');

// Storefront pricing rules (keep these in sync with the customer checkout page)
const DELIVERY_FEE = 2.99;
const FREE_DELIVERY_THRESHOLD = 35;
const PAYMENT_METHODS = ['SSLCommerz', 'Stripe', 'Cash on Delivery'];
const CALLBACK_OUTCOMES = { '/success': 'success', '/fail': 'fail', '/cancel': 'cancel' };

const OBJECT_ID_PATTERN = /^[a-f\d]{24}$/i;
const PHONE_PATTERN = /^[+\d][\d\s\-()]{6,19}$/;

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
const ordersCollection = db.collection('orders');
const couponsCollection = db.collection('coupons');
const transactionsCollection = db.collection('transactions');
const countersCollection = db.collection('counters');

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

// BetterAuth stores user _id as an ObjectId, while orders keep userId as a string
const findUserById = async (userId) => {
  const id = typeof userId === 'string' ? userId.trim() : '';

  if (!id) return null;

  if (OBJECT_ID_PATTERN.test(id)) {
    const user = await userCollection.findOne({ _id: new ObjectId(id) });
    if (user) return user;
  }

  return userCollection.findOne({ _id: id });
};

const toProfile = (user) => ({
  id: user._id.toString(),
  name: user.name || '',
  email: user.email || '',
  phone: user.phone || '',
  address: user.address || '',
  role: String(user.role || 'customer').toLowerCase(),
});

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
const evaluateCoupon = (coupon, subtotal) => {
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

/* ---------- Products ---------- */

app.get('/products', async (req, res) => {
  const products = await productCollection.find().toArray();
  res.send(products);
});

/* ---------- Customer overview ---------- */

// Customer dashboard overview (dynamic stats + recent orders via aggregation)
app.get('/api/customers/overview', async (req, res) => {
  try {
    const userId = String(req.query.userId || '').trim();

    if (!userId) {
      return res.status(400).json({ message: 'userId is required' });
    }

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

app.get('/api/customers/profile', async (req, res) => {
  try {
    const userId = String(req.query.userId || '').trim();

    if (!userId) {
      return res.status(400).json({ message: 'userId is required' });
    }

    const user = await findUserById(userId);

    if (!user) {
      return res.status(404).json({ message: 'Customer profile not found' });
    }

    res.json({ profile: toProfile(user) });
  } catch (error) {
    console.error('Customer profile error:', error);
    res.status(500).json({ message: 'Failed to load customer profile' });
  }
});

app.put('/api/customers/profile', async (req, res) => {
  try {
    const body = req.body || {};
    const userId = String(body.userId || '').trim();

    if (!userId) {
      return res.status(400).json({ message: 'userId is required' });
    }

    const user = await findUserById(userId);

    if (!user) {
      return res.status(404).json({ message: 'Customer profile not found' });
    }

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

app.get('/api/customers/orders', async (req, res) => {
  try {
    const userId = String(req.query.userId || '').trim();

    if (!userId) {
      return res.status(400).json({ message: 'userId is required' });
    }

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

app.get('/api/customers/orders/:id', async (req, res) => {
  try {
    const userId = String(req.query.userId || '').trim();
    const orderId = String(req.params.id || '').trim();

    if (!userId) {
      return res.status(400).json({ message: 'userId is required' });
    }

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
app.patch('/api/customers/orders/:id/cancel', async (req, res) => {
  try {
    const userId = String(req.body?.userId || '').trim();
    const orderId = String(req.params.id || '').trim();

    if (!userId) {
      return res.status(400).json({ message: 'userId is required' });
    }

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

    const now = new Date();

    await ordersCollection.updateOne(
      { _id: order._id, status: 'Pending' },
      {
        $set: {
          status: 'Cancelled',
          cancelledAt: now,
          cancelReason: 'Cancelled by customer',
          updatedAt: now,
        },
      }
    );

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

/* ---------- Coupons ---------- */

app.post('/api/coupons/validate', async (req, res) => {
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

/* ---------- Checkout + simulated payment gateway ---------- */

app.post('/api/payments/initiate', async (req, res) => {
  try {
    const body = req.body || {};
    const userId = String(body.userId || '').trim();
    const user = await findUserById(userId);

    if (!user) {
      return res
        .status(404)
        .json({ message: 'Customer account not found. Please sign in again.' });
    }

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

    const paymentMethod = String(body.paymentMethod || '').trim();
    if (!PAYMENT_METHODS.includes(paymentMethod)) {
      return res
        .status(400)
        .json({ message: 'Please choose a valid payment method.' });
    }

    const isCashOnDelivery = paymentMethod === 'Cash on Delivery';
    const requestedRoute = String(body.callbackRoute || '').trim();
    let callbackRoute = '/success';

    if (!isCashOnDelivery) {
      if (!CALLBACK_OUTCOMES[requestedRoute]) {
        return res.status(400).json({
          message: 'Please choose a valid callback simulation route.',
        });
      }
      callbackRoute = requestedRoute;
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

    const orderItems = [];

    for (const [productId, quantity] of quantityByProduct.entries()) {
      const product = productsById.get(productId);

      if (!product) {
        return res.status(400).json({
          message:
            'One or more products in your cart are no longer available. Please review your cart.',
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
    const orderNumber = await getNextOrderNumber();
    const transactionId = makeTransactionId();

    // One order per checkout, even when the cart spans several stores
    const orderDoc = {
      orderNumber,
      userId: user._id.toString(),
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
      paymentMethod,
      callbackRoute,
      paymentStatus: 'Unpaid',
      // Cash on Delivery has no gateway step, so it is finalised right away
      paymentOutcome: isCashOnDelivery ? 'success' : 'pending',
      transactionId,
      paidAt: null,
      cancelledAt: null,
      cancelReason: null,
      status: 'Pending',
      createdAt: now,
      updatedAt: now,
      isSample: false,
    };

    const orderResult = await ordersCollection.insertOne(orderDoc);
    const orderId = orderResult.insertedId.toString();

    await transactionsCollection.insertOne({
      transactionId,
      orderId,
      orderNumber,
      userId: user._id.toString(),
      customerName,
      customerEmail: user.email || '',
      storeId: primaryItem.storeId,
      storeName: primaryItem.storeName,
      amount: totalAmount,
      currency: 'USD',
      paymentMethod,
      gateway: paymentMethod,
      paymentStatus: isCashOnDelivery ? 'Unpaid' : 'Pending',
      paymentOutcome: orderDoc.paymentOutcome,
      createdAt: now,
      updatedAt: now,
      paidAt: null,
      isSample: false,
    });

    const apiBase = (
      process.env.API_BASE_URL || `${req.protocol}://${req.get('host')}`
    ).replace(/\/+$/, '');

    // Online gateways bounce through the simulated callback route chosen at checkout
    const redirectUrl = isCashOnDelivery
      ? `${CLIENT_URL}/dashboard/customer/checkout/result?status=success&orderId=${orderId}&txn=${transactionId}&method=cod`
      : `${apiBase}/api/payments${callbackRoute}?orderId=${orderId}&txn=${transactionId}`;

    res.status(201).json({
      message: isCashOnDelivery
        ? 'Order placed successfully. Pay in cash when it arrives.'
        : 'Order created. Continue to the payment gateway.',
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

// Simulated gateway callbacks: /success, /fail and /cancel all share one handler.
// The first callback for a transaction decides the outcome; repeats are idempotent.
const handlePaymentCallback = (outcome) => async (req, res) => {
  const orderId = String(req.query.orderId || '').trim();
  const txn = String(req.query.txn || '').trim();

  const resultUrl = (status, id = orderId, transaction = txn) =>
    `${CLIENT_URL}/dashboard/customer/checkout/result?status=${encodeURIComponent(status)}&orderId=${encodeURIComponent(id)}&txn=${encodeURIComponent(transaction)}`;

  try {
    if (!OBJECT_ID_PATTERN.test(orderId) || !txn) {
      return res.redirect(resultUrl('fail', '', ''));
    }

    const now = new Date();
    const outcomeUpdates = {
      success: {
        order: {
          status: 'Confirmed',
          paymentStatus: 'Paid',
          paymentOutcome: 'success',
          paidAt: now,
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
          cancelReason: 'Payment failed',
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
          cancelReason: 'Payment cancelled',
          updatedAt: now,
        },
        transaction: {
          paymentStatus: 'Unpaid',
          paymentOutcome: 'cancel',
          updatedAt: now,
        },
      },
    }[outcome];

    if (!outcomeUpdates) {
      return res.redirect(resultUrl('fail'));
    }

    const updatedOrder = unwrapFindOneAndUpdate(
      await ordersCollection.findOneAndUpdate(
        { _id: new ObjectId(orderId), transactionId: txn, paymentOutcome: 'pending' },
        { $set: outcomeUpdates.order },
        { returnDocument: 'after' }
      )
    );

    if (!updatedOrder) {
      // Already finalised (or never matched): report the stored outcome as-is
      const existing = await ordersCollection.findOne({
        _id: new ObjectId(orderId),
        transactionId: txn,
      });

      if (!existing) {
        return res.redirect(resultUrl('fail', '', ''));
      }

      return res.redirect(
        resultUrl(existing.paymentOutcome || 'fail', orderId, txn)
      );
    }

    await transactionsCollection.updateOne(
      { transactionId: txn, orderId },
      { $set: outcomeUpdates.transaction }
    );

    return res.redirect(resultUrl(outcome, orderId, txn));
  } catch (error) {
    console.error(`Payment ${outcome} callback error:`, error);
    return res.redirect(resultUrl('fail'));
  }
};

app.get('/api/payments/success', handlePaymentCallback('success'));
app.get('/api/payments/fail', handlePaymentCallback('fail'));
app.get('/api/payments/cancel', handlePaymentCallback('cancel'));

app.get('/', async (req, res) => {
  res.send('Server is running fine...');
});

try {
  await ensureOrderCounter();
} catch (error) {
  console.error('Order counter check failed:', error);
}

app.listen(port, () => {
  console.log(`Server is running on port ${port}`);
});
