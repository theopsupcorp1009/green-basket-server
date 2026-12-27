# 🖥️ GreenBasket Server

The REST API behind **GreenBasket**, a smart grocery marketplace and delivery platform. Built with **Node.js**, **Express 5**, and **MongoDB**, it powers the product catalog, categories, customer carts, wishlists and orders, coupons, notifications, image uploads, the admin, store manager, and customer dashboards, and **SSLCommerz** hosted checkout with Cash on Delivery as an alternative.

🔗 **Live API:** [green-basket-server-drab.vercel.app](https://green-basket-server-drab.vercel.app/)
📦 **Server Repository:** [theopsupcorp1009/green-basket-server](https://github.com/theopsupcorp1009/green-basket-server)
🌐 **Frontend App:** [green-basket-grocery-market.vercel.app](https://green-basket-grocery-market.vercel.app)
📦 **Frontend Repository:** [theopsupcorp1009/green-basket-grocery-market](https://github.com/theopsupcorp1009/green-basket-grocery-market)

---

## ✨ Features

- **Catalog API**: public product listing that hides products from deactivated stores
- **Role-based dashboards API** for customers, store managers, and admins, with statistics built from **MongoDB aggregation pipelines**
- **JWT session verification** with `jose`: signature, algorithm, issuer, audience, and expiry are checked, then the live session, the active account, and the real database role
- **Role middleware** (`requireAuth`, `requireRole`) so identity always comes from the verified token and client-sent user IDs are never trusted
- **Store isolation**: managers can only read, edit, or delete products and orders from their own stores
- **Multi-store managers**: a manager can work with several approved stores and pick one with a `storeId` parameter, and ids that are not assigned to them are rejected
- **Store requests**: managers ask to add, update, or delete a store, and admins move each request from `pending` to `reviewing` and then `accepted` or `rejected` with a reason (one open request per manager)
- **Category approval**: managers request new categories, admins approve or reject them, and only approved categories reach the storefront and product forms
- **Server-side cart and wishlist** saved per account in MongoDB, with stock checks and a quantity limit of 99
- **Notifications**: admins get a shared feed of new store requests, managers hear about each review step, and read state is kept per user
- **Inventory tracking**: stock is reserved when an order is placed or paid, restored exactly once on cancellation or failure, and every change is logged in a stock movements ledger
- **Order management** with the status flow Pending, Confirmed, Processing, Ready for Delivery, Out for Delivery, Delivered, or Cancelled
- **Coupon system**: admins create coupons, customers validate them at checkout, with expiry and usage limit checks and backend-calculated discounts
- **Delivery fee rules**: a flat $2.99 fee for orders under $35, free delivery above
- **SSLCommerz payments** with success, fail, and cancel callbacks, a server-to-server IPN endpoint, and real-time reconciliation
- **Server-side payment validation**: an order becomes `Paid` only after the SSLCommerz validator confirms the transaction ID, amount, and currency
- **Idempotent payment handling**: repeated or forged callbacks cannot change a finalized payment, and a coupon is consumed only once
- **Cash on Delivery** orders saved immediately as unpaid
- **Paid orders without stock** are flagged with a `stockIssue` instead of failing a confirmed payment
- **Image uploads** with Multer, forwarded to [imgbb](https://imgbb.com/)
- **Account controls**: admins can activate or deactivate users and managers, which also ends their sessions
- Optional **seed script** for sample orders, transactions, and coupons
- Health check route at `/`

---

## 🖥️ Tech Stack

| Layer          | Technology                                             |
|----------------|---------------------------------------------------------|
| Runtime        | [Node.js](https://nodejs.org/) (ES Modules)             |
| Framework      | [Express](https://expressjs.com/) 5                     |
| Database       | [MongoDB](https://www.mongodb.com/) (official driver 7) |
| Authentication | JWT verification with [jose](https://github.com/panva/jose) |
| File Uploads   | Multer, imgbb API                                       |
| Payments       | SSLCommerz hosted checkout (sandbox and live)           |
| Middleware     | cors, express.json                                      |
| Configuration  | dotenv                                                  |
| Deployment     | Vercel                                                  |

### npm packages used

`express`, `mongodb`, `jose`, `multer`, `cors`, `dotenv`

---

## 📂 Project Structure

```
green-basket-server/
├── index.js          # Express app, middleware, dashboards, and SSLCommerz payments
├── seed-orders.js    # Optional seed data for orders, transactions, and coupons
├── .env.example      # Documented environment variables (no secrets)
├── package.json
└── .gitignore
```

---

## 🔌 API Reference

Protected routes require a JWT minted by the frontend:

```http
Authorization: Bearer <token>
```

### Public

| Method | Endpoint                | Description                                 |
|--------|-------------------------|---------------------------------------------|
| GET    | `/`                     | Health check                                |
| GET    | `/products`             | List storefront products                    |
| GET    | `/api/categories`       | List approved categories                    |
| GET    | `/api/payments/config`  | Tell the client whether online payment is configured, and its mode |

### Customer

| Method | Endpoint                             | Description                          |
|--------|--------------------------------------|--------------------------------------|
| GET    | `/api/customers/overview`            | Dashboard statistics and recent orders |
| GET    | `/api/customers/orders`              | List own orders                      |
| GET    | `/api/customers/orders/:id`          | Get one order                        |
| PATCH  | `/api/customers/orders/:id/cancel`   | Cancel an order                      |
| POST   | `/api/coupons/validate`              | Validate a coupon code               |
| POST   | `/api/payments/initiate`             | Place an order (SSLCommerz or Cash on Delivery) |
| POST   | `/api/payments/reconcile`            | Check a pending online payment in real time |

### Any signed-in role

| Method | Endpoint                | Description                                  |
|--------|-------------------------|----------------------------------------------|
| GET    | `/api/customers/profile`| Get own profile                              |
| PUT    | `/api/customers/profile`| Update own profile                           |
| POST   | `/api/uploads/image`    | Upload an image (profile uploads are allowed during sign-up, product uploads need manager or admin) |
| GET    | `/api/cart`             | Get the cart                                 |
| POST   | `/api/cart/items`       | Add a product to the cart                    |
| PATCH  | `/api/cart/items/:productId` | Change a cart item's quantity           |
| DELETE | `/api/cart/items/:productId` | Remove a cart item                      |
| DELETE | `/api/cart`             | Clear the cart                               |
| GET    | `/api/wishlist`         | Get the wishlist                             |
| POST   | `/api/wishlist/items`   | Add a product to the wishlist                |
| DELETE | `/api/wishlist/items/:productId` | Remove a wishlist item              |
| GET    | `/api/notifications`    | List recent notifications (latest 30)        |
| PATCH  | `/api/notifications/read-all` | Mark all notifications as read         |
| PATCH  | `/api/notifications/:id/read` | Mark one notification as read          |

### Store Manager

| Method | Endpoint                             | Description                          |
|--------|--------------------------------------|--------------------------------------|
| GET    | `/api/manager/overview`              | Statistics for the manager's store   |
| GET    | `/api/manager/stores`                | List the stores the manager can switch between |
| GET    | `/api/manager/products`              | List the selected store's products (`?storeId=`) |
| GET    | `/api/manager/products/:id`          | Get one product of the selected store |
| GET    | `/api/manager/categories`            | List approved categories and the manager's own requests |
| POST   | `/api/manager/categories`            | Request a new category               |
| GET    | `/api/manager/store-requests`        | List the manager's store requests    |
| POST   | `/api/manager/store-requests`        | Request to add, update, or delete a store |
| POST   | `/api/products`                      | Add a product                        |
| PUT    | `/api/products/:id`                  | Update a product                     |
| PUT    | `/api/products/:id/image`            | Replace a product image (manager or admin) |
| DELETE | `/api/products/:id`                  | Delete a product                     |
| GET    | `/api/manager/orders`                | List incoming orders                 |
| PATCH  | `/api/manager/orders/:id/status`     | Update an order's status             |

### Admin

| Method | Endpoint                          | Description                                  |
|--------|-----------------------------------|----------------------------------------------|
| GET    | `/api/admin/overview`             | Platform statistics and revenue              |
| GET    | `/api/admin/managers`             | List store managers                          |
| PATCH  | `/api/admin/managers/:id/store`   | Assign or change a manager's store           |
| GET    | `/api/admin/users`                | List users                                   |
| PATCH  | `/api/admin/users/:id/status`     | Activate or deactivate a user                |
| GET    | `/api/admin/store-requests`       | List manager store requests                  |
| PATCH  | `/api/admin/store-requests/:id/review` | Set a request to `reviewing`, `accepted`, or `rejected` |
| GET    | `/api/admin/categories`           | List all categories including pending requests |
| PATCH  | `/api/admin/categories/:id/review`| Approve or reject a category request         |
| GET    | `/api/admin/stores`               | List stores                                  |
| POST   | `/api/admin/stores`               | Create a store                               |
| PATCH  | `/api/admin/stores/:storeId`      | Update a store                               |
| DELETE | `/api/admin/stores/:storeId`      | Delete a store                               |
| GET    | `/api/admin/products`             | List all products                            |
| POST   | `/api/admin/products`             | Add a product                                |
| PUT    | `/api/admin/products/:id`         | Update a product                             |
| DELETE | `/api/admin/products/:id`         | Delete a product                             |
| GET    | `/api/admin/orders`               | List all orders                              |
| GET    | `/api/admin/transactions`         | List all payment transactions                |
| GET    | `/api/admin/coupons`              | List coupons                                 |
| POST   | `/api/admin/coupons`              | Create a coupon                              |
| PATCH  | `/api/admin/coupons/:id`          | Update a coupon                              |
| DELETE | `/api/admin/coupons/:id`          | Delete a coupon                              |

### Payment callbacks (SSLCommerz)

| Method     | Endpoint                | Description                                        |
|------------|-------------------------|----------------------------------------------------|
| POST       | `/api/payments/success` | Browser callback after a successful payment, validated server-side |
| POST       | `/api/payments/fail`    | Browser callback after a failed payment            |
| POST       | `/api/payments/cancel`  | Browser callback after the shopper cancels         |
| POST       | `/api/payments/ipn`     | Server-to-server Instant Payment Notification      |
| GET        | `/api/payments/success`, `/fail`, `/cancel` | Read-only status lookups that never change payment state |

### Status codes

| Code | Meaning                                                              |
|------|----------------------------------------------------------------------|
| 200  | Request succeeded                                                    |
| 201  | Resource created                                                     |
| 400  | Validation failed or the action is not allowed in the current state  |
| 401  | Missing, invalid, expired, or outdated token                         |
| 403  | Wrong role or deactivated account                                    |
| 404  | Record not found                                                     |
| 409  | Conflict, for example a duplicate category, a second open store request, or cancelling an order that is already paid |
| 502 / 503 | Payment gateway unavailable or not configured                   |
| 500  | Internal server error                                                |

---

## 💳 Payment Flow

1. The customer submits checkout. `POST /api/payments/initiate` re-validates the customer, items, stock, coupon, and totals on the server, so prices are never trusted from the browser.
2. For **SSLCommerz**, the server opens a hosted checkout session first. Only after the gateway returns a payment page URL does it save the order and transaction, so no orphan orders are left behind.
3. The shopper pays on the SSLCommerz page, which then calls the success, fail, or cancel endpoint. The server redirects the browser to the result page on the frontend.
4. A payment is accepted only when the SSLCommerz validator reports a valid status and the transaction ID, amount, and currency match the stored order.
5. The result page polls `POST /api/payments/reconcile` while the order is pending, so it flips to success even if the callback never reached the server.

| Outcome                 | Order status | Payment status |
|-------------------------|--------------|----------------|
| Validated success       | Confirmed    | Paid           |
| Failed or invalid       | Cancelled    | Failed         |
| Cancelled at the gateway| Cancelled    | Unpaid         |
| Cash on Delivery        | Pending      | Unpaid         |

Once an order is `Paid`, no later fail, cancel, or forged callback can downgrade it, and unpaid online orders can only be cancelled, never moved forward by a manager.

---

## 🔄 Approval Workflows

**Store requests**

1. A manager sends a request of type `add`, `update`, or `delete`. Update and delete requests apply to the store currently selected in the store switcher.
2. Admins are notified and the request appears as `pending`.
3. An admin starts a review (`reviewing`), then accepts or rejects it, with an optional reason of up to 200 characters.
4. Accepting applies the change, and the manager is notified of every step.

**Category requests**

1. A manager requests a category name. Names that already exist are rejected, and a rejected name can be requested again.
2. An admin approves or rejects it.
3. Only `approved` categories are returned by `GET /api/categories` and accepted in product forms. A default set of categories is seeded on startup.

---

## 📦 Inventory Flow

- Stock is reserved when a Cash on Delivery order is placed or an online payment is confirmed.
- Cancelling an order, or a failed or cancelled payment, restores the stock and the coupon use exactly once.
- Each change is written to the `stockMovements` collection with the previous and new stock, the actor, and a note.

---

## 🗄️ Database

Data lives in a MongoDB database named `greenbasket-database`, shared with the frontend. User accounts and sessions are managed by better-auth in the frontend, and this server reads the same `user` and `session` collections.

| Collection       | Purpose                                                         |
|------------------|------------------------------------------------------------------|
| `products`       | Grocery products with store, category, unit, price, discount, and stock |
| `stores`         | Store catalog                                                   |
| `categories`     | Categories with `pending`, `approved`, or `rejected` status     |
| `storeRequests`  | Manager requests to add, update, or delete a store              |
| `notifications`  | Store request alerts with per-user read state                   |
| `carts`          | One cart per user                                               |
| `wishlists`      | One wishlist per user                                           |
| `orders`         | Customer orders with payment and stock details                  |
| `transactions`   | Payment records with gateway metadata                           |
| `coupons`        | Discount coupons with expiry and usage limits                   |
| `stockMovements` | Inventory ledger                                                |

---

## 🚀 Getting Started

### Prerequisites

- Node.js 18+ (recommended: latest LTS)
- npm
- A MongoDB database (local or [MongoDB Atlas](https://www.mongodb.com/atlas))
- An [imgbb](https://api.imgbb.com/) API key
- SSLCommerz sandbox credentials from the [merchant panel](https://developer.sslcommerz.com/registration/)
- The [GreenBasket frontend](https://github.com/theopsupcorp1009/green-basket-grocery-market), which creates users and issues JWTs

### Installation

```bash
# Clone the repository
git clone https://github.com/theopsupcorp1009/green-basket-server.git
cd green-basket-server

# Install dependencies
npm install

# Create your environment file
cp .env.example .env
```

### Environment Variables

Fill in `.env`:

```env
MONGODB_URL=your_mongodb_connection_string
PORT=5000
CLIENT_URL=http://localhost:3000
IMGBB_API_KEY=your_imgbb_api_key

SSLCOMMERZ_STORE_ID=your_store_id
SSLCOMMERZ_STORE_PASS=your_store_password
SSLCOMMERZ_STORE_IS_LIVE=false

# Optional: public HTTPS origin of this API, for tunnels or reverse proxies
# API_BASE_URL=https://your-public-url

JWT_SECRET=your_shared_jwt_secret
```

| Variable                   | Required         | Description                                                     |
|----------------------------|------------------|------------------------------------------------------------------|
| `MONGODB_URL`              | Yes              | Connection string, shared with the frontend                      |
| `JWT_SECRET`               | Yes              | Must match the frontend exactly                                  |
| `CLIENT_URL`               | Recommended      | Frontend origin for CORS and payment redirects                   |
| `PORT`                     | No               | Defaults to `5000`                                               |
| `IMGBB_API_KEY`            | For uploads      | Used by the image upload route                                   |
| `SSLCOMMERZ_STORE_ID`      | For online payment | Store ID from SSLCommerz                                       |
| `SSLCOMMERZ_STORE_PASS`    | For online payment | Backend only, never sent to the browser                        |
| `SSLCOMMERZ_STORE_IS_LIVE` | No               | `false` for sandbox (default), `true` for live payments          |
| `API_BASE_URL`             | Optional         | Public API origin used to build callback and IPN URLs            |

> Keep `.env` out of version control and never share real credentials publicly.

### Run the server

```bash
node index.js
```

The API will be available at `http://localhost:5000`. Visit `/` to confirm it is running.

### Seed sample data (optional)

```bash
npm run seed:orders
```

This adds sample orders, matching transactions, and the `FRESH10` and `SAVE5` coupons for existing demo customers. It is safe to re-run.

### Test payment callbacks locally

SSLCommerz must reach your callback and IPN URLs over public HTTPS. Expose your local server with a tunnel and set `API_BASE_URL` to the tunnel address.

---

## 🌐 Deployment

The server is deployed on **Vercel**. The Express app is exported from `index.js` so it can run as a serverless function.

To deploy your own copy:

1. Push this repository to your GitHub account without the `.env` file.
2. Import the project into [Vercel](https://vercel.com/new).
3. Add all the environment variables listed above in the Vercel project settings.
4. Set `CLIENT_URL` to your deployed frontend and `API_BASE_URL` to your deployed API so payment callbacks return correctly.
5. Allow Vercel's outbound IP addresses in your MongoDB Atlas network access settings.

---

## 🤝 Contributing

Contributions, issues, and feature requests are welcome!

1. Fork the project
2. Create your feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'Add some amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

---

## 📄 License

This project is licensed under the ISC License.

---

## 🙏 Acknowledgments

- Built with [Express](https://expressjs.com/) and the [MongoDB Node.js driver](https://www.mongodb.com/docs/drivers/node/current/)
- Token verification by [jose](https://github.com/panva/jose)
- Payments by [SSLCommerz](https://www.sslcommerz.com/) and image hosting by [imgbb](https://imgbb.com/)
- Hosted on [Vercel](https://vercel.com/)

---

## 📝 Project Summary

**GreenBasket Server** is the backend of a multi-store grocery marketplace, exposing a role-based REST API for the storefront, customer, store manager, and admin dashboards. Built with Express 5 and the native MongoDB driver in ES Module style, it verifies a signed JWT on every protected route, re-checks the live session, account status, and database role, and keeps managers inside their own store. Managers can run several stores and submit store and category requests that admins review, with notifications at each step. Carts and wishlists are stored per account, inventory is reserved and restored with an audit ledger, and dashboard statistics come from MongoDB aggregation pipelines, and checkout supports SSLCommerz hosted payments and Cash on Delivery, with payments accepted only after server-side validation, idempotent callbacks, and real-time reconciliation. The project demonstrates practical experience with RESTful API design, token-based authorization, payment gateway integration, file uploads, MongoDB data modeling and analytics, and serverless deployment on Vercel.
