import express from 'express'
import cors from 'cors'
import 'dotenv/config'
import { MongoClient } from 'mongodb';

const app = express();
app.use(cors());
app.use(express.json());

const port = process.env.PORT || 5000;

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
const shopCollection = db.collection('shops');
const customerCollection = db.collection('customers');
const ordersCollection = db.collection('orders');

app.get('/products', async(req, res)=>{
  const products = await productCollection.find().toArray();
  res.send(products);
})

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

app.get('/', async(req, res)=>{
    res.send('Server is running fine...');
})

app.listen(port, () => {
  console.log(`Server is running on port ${port}`);
});