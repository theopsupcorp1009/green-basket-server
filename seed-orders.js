import "dotenv/config";
import { MongoClient } from "mongodb";

/**
 * Seeds a few sample orders for the existing GreenBasket users so the
 * Customer Overview dashboard can be demonstrated with live data.
 *
 * Run from the server folder:  npm run seed:orders
 * Safe to re-run: only orders created by this script (isSample: true) are replaced.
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
    paymentMethod: "Cash on Delivery",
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
    paymentStatus: "Unpaid",
    paymentMethod: "Cash on Delivery",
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

// Existing demo customers (in a stable order so order numbers stay predictable).
const seedEmails = [
  "khan.dipu2001@gmail.com",
  "mrkhan.ds.swe@gmail.com",
  "dipu35-393@diu.edu.bd",
];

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

  const users = await usersCollection
    .find({ email: { $in: seedEmails } })
    .toArray();
  const usersByEmail = new Map(users.map((user) => [user.email, user]));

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
        unit: product.unit,
        price,
        quantity,
        lineTotal: roundMoney(price * quantity),
      };
    });

    const totalAmount = roundMoney(
      items.reduce((sum, item) => sum + item.lineTotal, 0)
    );

    // Newest order first in the dashboard; stagger slightly per user.
    const createdAt = new Date(
      Date.now() - template.daysAgo * 24 * 60 * 60 * 1000 - userIndex * 11 * 60 * 1000
    );

    return {
      orderNumber: String(template.baseOrderNumber - userIndex),
      userId: user._id.toString(),
      customerName: user.name,
      customerEmail: user.email,
      storeId: STORE.storeId,
      storeName: STORE.storeName,
      items,
      totalAmount,
      paymentStatus: template.paymentStatus,
      paymentMethod: template.paymentMethod,
      status: template.status,
      isSample: true,
      createdAt,
      updatedAt: createdAt,
    };
  };

  const orders = [];

  seedEmails.forEach((email, userIndex) => {
    const user = usersByEmail.get(email);

    if (!user) {
      console.warn(`Skipping ${email} (user not found)`);
      return;
    }

    orderTemplates.forEach((template) => {
      orders.push(buildOrder(template, user, userIndex));
    });
  });

  if (orders.length === 0) {
    console.log("No matching users found. Nothing to seed.");
    process.exit(0);
  }

  const orderNumbers = orders.map((order) => order.orderNumber);

  // Replace only the sample orders created by this script.
  const removed = await ordersCollection.deleteMany({
    isSample: true,
    orderNumber: { $in: orderNumbers },
  });

  await ordersCollection.insertMany(orders);
  await ordersCollection.createIndex({ userId: 1, createdAt: -1 });

  console.log(
    `Replaced ${removed.deletedCount} old sample order(s) with ${orders.length} new sample order(s):`
  );

  for (const order of orders) {
    console.log(
      `  #${order.orderNumber} | ${order.customerEmail} | ${order.status} | $${order.totalAmount.toFixed(2)} | ${order.items.length} item(s)`
    );
  }
} catch (error) {
  console.error("Failed to seed sample orders:", error);
  process.exitCode = 1;
} finally {
  await client.close();
}
