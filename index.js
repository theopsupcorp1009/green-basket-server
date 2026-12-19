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

app.get('/products', async(req, res)=>{
  const products = productCollection.find().toArray();
  res.send(products);
})

app.get('/', async(req, res)=>{
    res.send('Server is running fine...');
})

app.listen(port, () => {
  console.log(`Server is running on port ${port}`);
});