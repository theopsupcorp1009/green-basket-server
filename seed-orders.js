import "dotenv/config";
import { MongoClient } from "mongodb";

/**
 * Seeds sample GreenBasket data for the existing demo customers:
 *   - 3 orders per customer (Pending, Delivered, Cancelled) with ORD-#### numbers
 *   - matching payment transactions (for the future admin Transactions page)
 *   - the FRESH10 and SAVE5 coupons used at checkout
 *   - default phone/address on the customer profiles (only when missing)
 *
 * Run from the server folder:  npm run seed:orders
 * Safe to re-run: only records created by this script are replaced.
 */

const MONGODB_URL = process.env.MONGODB_URL;

if (!MONGODB_URL) {
  console.error("MONGODB_URL is missing. Add it to green-basket-server/.env first.");
  process.exit(1);
}

const STORE = {
  storeId: "store_valley_organics",
  storeName: "Valley Organics",
};

// One basket per status. Prices are read from the live products collection.
const orderTemplates = [
  {
    status: "Pending",
    paymentStatus: "Unpaid",
    paymentMethod: "Cash on Delivery",
    paymentOutcome: "success",
    callbackRoute: "/success",
    cancelReason: null,
    daysAgo: 1,
    baseOrderNumber: 1054,
    items: [
      { match: /avocado/i, quantity: 1 },
      { match: /spinach/i, quantity: 6 },
      { match: /banana/i, quantity: 4 },
      { match: /pepper/i, quantity: 2 },
    ],
  },
  {
    status: "Delivered",
    paymentStatus: "Paid",
    paymentMethod: "SSLCommerz",
    paymentOutcome: "success",
    callbackRoute: "/success",
    cancelReason: null,
    daysAgo: 4,
    baseOrderNumber: 1049,
    items: [
      { match: /avocado/i, quantity: 2 },
      { match: /strawberr/i, quantity: 2 },
      { match: /eggs/i, quantity: 2 },
    ],
  },
  {
    status: "Cancelled",
    paymentStatus: "Failed",
    paymentMethod: "SSLCommerz",
    paymentOutcome: "fail",
    callbackRoute: "/fail",
    cancelReason: "Payment failed",
    daysAgo: 9,
    baseOrderNumber: 1041,
    items: [
      { match: /avocado/i, quantity: 2 },
      { match: /strawberr/i, quantity: 1 },
      { match: /eggs/i, quantity: 1 },
      { match: /spinach/i, quantity: 1 },
    ],
  },
];

// Existing demo customers (stable order so ORD- numbers stay predictable).
const profileSeeds = [
  {
    email: "khan.dipu2001@gmail.com",
    phone: "+1 (555) 234-5678",
    address: "742 Evergreen Terrace, Apt 4B, Springfield, IL 62704",
  },
  {
    email: "mrkhan.ds.swe@gmail.com",
    phone: "+1 (555) 418-9032",
    address: "118 Market Street, Suite 210, Brooklyn, NY 11201",
  },
  {
    email: "dipu35-393@diu.edu.bd",
    phone: "+1 (555) 672-1140",
    address: "29 Cedar Lane, Austin, TX 78701",
  },
];

const couponSeeds = [
  {
    code: "FRESH10",
    type: "percent",
    value: 10,
    minOrder: 0,
    description: "10% off your order",
  },
  {
    code: "SAVE5",
    type: "fixed",
    value: 5,
    minOrder: 15,
    description: "$5 off orders of $15 or more",
  },
];

// New live orders start at ORD-2001 so sample data never collides with them.
const STARTING_ORDER_SEQUENCE = 2000;

const roundMoney = (value) => Math.round(value * 100) / 100;

const getFinalPrice = (product) => {
  const price = Number(product.price) || 0;
  const discountPrice =
    product.discountPrice != null ? Number(product.discountPrice) : null;

  return discountPrice !== null && discountPrice < price
    ? discountPrice
    : price;
};

const client = new MongoClient(MONGODB_URL);

try {
  await client.connect();
  const db = client.db("greenbasket-database");
  const usersCollection = db.collection("user");
  const productsCollection = db.collection("products");
  const ordersCollection = db.collection("orders");
  const transactionsCollection = db.collection("transactions");
  const couponsCollection = db.collection("coupons");
  const countersCollection = db.collection("counters");

  const users = await usersCollection
    .find({ email: { $in: profileSeeds.map((seed) => seed.email) } })
    .toArray();
  const usersByEmail = new Map(users.map((user) => [user.email, user]));

  // Fill in default profile details without overwriting anything already saved
  for (const seed of profileSeeds) {
    const user = usersByEmail.get(seed.email);
    if (!user) continue;

    const missingFields = {};

    if (!user.phone) missingFields.phone = seed.phone;
    if (!user.address) missingFields.address = seed.address;

    if (Object.keys(missingFields).length > 0) {
      await usersCollection.updateOne(
        { _id: user._id },
        { $set: missingFields }
      );
      Object.assign(user, missingFields);
      console.log(`Profile details added for ${seed.email}`);
    }
  }

  // Upsert coupons so re-running keeps them active and up to date
  for (const coupon of couponSeeds) {
    await couponsCollection.updateOne(
      { code: coupon.code },
      { $set: { ...coupon, active: true, isSample: true, updatedAt: new Date() } },
      { upsert: true }
    );
  }
  console.log(`Coupons ready: ${couponSeeds.map((coupon) => coupon.code).join(", ")}`);

  const storeProducts = await productsCollection
    .find({ storeId: STORE.storeId })
    .toArray();

  const findProduct = (pattern) => {
    const product = storeProducts.find((item) => pattern.test(item.name));

    if (!product) {
      throw new Error(
        `No ${STORE.storeName} product found matching ${pattern}. Run this after seeding products.`
      );
    }

    return product;
  };

  const buildOrder = (template, user, userIndex) => {
    const items = template.items.map(({ match, quantity }) => {
      const product = findProduct(match);
      const price = getFinalPrice(product);

      return {
        productId: product._id.toString(),
        name: product.name,
        image: product.image,
        price,
        quantity,
        unit: product.unit,
        storeId: product.storeId || STORE.storeId,
        storeName: product.storeName || STORE.storeName,
        lineTotal: roundMoney(price * quantity),
      };
    });

    const subtotal = roundMoney(
      items.reduce((sum, item) => sum + item.lineTotal, 0)
    );
    const orderNumber = `ORD-${template.baseOrderNumber - userIndex}`;
    const transactionId = `TXN-SAMPLE-${template.baseOrderNumber - userIndex}`;

    // Newest order first in the dashboard; stagger slightly per user.
    const createdAt = new Date(
      Date.now() - template.daysAgo * 24 * 60 * 60 * 1000 - userIndex * 11 * 60 * 1000
    );
    const paidAt =
      template.paymentStatus === "Paid"
        ? new Date(createdAt.getTime() + 4 * 60 * 1000)
        : null;
    const cancelledAt = template.status === "Cancelled"
      ? new Date(createdAt.getTime() + 6 * 60 * 1000)
      : null;
    const storeIds = [...new Set(items.map((item) => item.storeId))];

    const order = {
      orderNumber,
      userId: user._id.toString(),
      customerName: user.name,
      customerEmail: user.email,
      contactNumber: user.phone || "",
      deliveryAddress: user.address || "",
      storeId: STORE.storeId,
      storeName: STORE.storeName,
      storeIds,
      items,
      subtotal,
      deliveryFee: 0,
      discountAmount: 0,
      couponCode: null,
      totalAmount: subtotal,
      paymentMethod: template.paymentMethod,
      callbackRoute: template.callbackRoute,
      paymentStatus: template.paymentStatus,
      paymentOutcome: template.paymentOutcome,
      transactionId,
      paidAt,
      cancelledAt,
      cancelReason: template.cancelReason,
      status: template.status,
      isSample: true,
      createdAt,
      updatedAt: cancelledAt || paidAt || createdAt,
    };

    const transaction = {
      transactionId,
      orderId: null, // linked after the order is inserted
      orderNumber,
      userId: user._id.toString(),
      customerName: user.name,
      customerEmail: user.email,
      storeId: STORE.storeId,
      storeName: STORE.storeName,
      amount: subtotal,
      currency: "USD",
      paymentMethod: template.paymentMethod,
      gateway: template.paymentMethod,
      paymentStatus: template.paymentStatus,
      paymentOutcome: template.paymentOutcome,
      isSample: true,
      createdAt,
      updatedAt: cancelledAt || paidAt || createdAt,
      paidAt,
    };

    return { order, transaction };
  };

  const orders = [];
  const transactions = [];

  profileSeeds.forEach((seed, userIndex) => {
    const user = usersByEmail.get(seed.email);

    if (!user) {
      console.warn(`Skipping ${seed.email} (user not found)`);
      return;
    }

    orderTemplates.forEach((template) => {
      const { order, transaction } = buildOrder(template, user, userIndex);
      orders.push(order);
      transactions.push(transaction);
    });
  });

  if (orders.length === 0) {
    console.log("No matching users found. Nothing to seed.");
    process.exit(0);
  }

  // Replace only the sample orders/transactions created by this script.
  const removedOrders = await ordersCollection.deleteMany({ isSample: true });
  await transactionsCollection.deleteMany({ isSample: true });

  const insertedOrders = await ordersCollection.insertMany(orders);

  orders.forEach((order, index) => {
    transactions[index].orderId = insertedOrders.insertedIds[index].toString();
  });

  await transactionsCollection.insertMany(transactions);
  await ordersCollection.createIndex({ userId: 1, createdAt: -1 });
  await transactionsCollection.createIndex({ transactionId: 1 }, { unique: true });

  // Keep the live order counter ahead of every existing order number
  const highestOrderNumber = orders.reduce(
    (highest, order) =>
      Math.max(highest, Number(order.orderNumber.replace(/[^0-9]/g, "")) || 0),
    STARTING_ORDER_SEQUENCE
  );
  await countersCollection.updateOne(
    { _id: "orderNumber" },
    { $max: { seq: highestOrderNumber } },
    { upsert: true }
  );

  console.log(
    `Replaced ${removedOrders.deletedCount} old sample order(s) with ${orders.length} new sample order(s):`
  );

  for (const order of orders) {
    console.log(
      `  #${order.orderNumber} | ${order.customerEmail} | ${order.status} | ${order.totalAmount.toFixed(2)} | ${order.items.length} item(s) | ${order.paymentMethod} / ${order.paymentStatus}`
    );
  }
} catch (error) {
  console.error("Failed to seed sample orders:", error);
  process.exitCode = 1;
} finally {
  await client.close();
}
