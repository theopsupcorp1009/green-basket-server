# GreenBasket API Server

Express + MongoDB backend for the **GreenBasket** grocery marketplace (Next.js frontend:
[green-basket-grocery-market](https://github.com/theopsupcorp1009/green-basket-grocery-market)).

It powers the storefront catalogue, customer accounts and orders, coupon validation,
image uploads, the admin / store manager / customer dashboards, and the **SSLCommerz
hosted checkout** with Cash on Delivery as a fallback.

## Tech stack

- Node.js (ES modules) + Express 5
- MongoDB Node.js driver 7 (`greenbasket-database`)
- Multer + imgbb for image uploads
- dotenv for configuration
- `jose` for verifying the HS256 JWT session tokens minted by the frontend
- SSLCommerz hosted checkout (sandbox and live) over HTTPS

## Getting started

```bash
cd green-basket-server
npm install
cp .env.example .env    # then fill in the values
node index.js
```

The API starts on `http://localhost:5000` (or `PORT`). Start the Next.js frontend on
`http://localhost:3000` (or update `CLIENT_URL`) so payment redirects land back on the
result page.

Optional seed data for the dashboard order lists:

```bash
npm run seed:orders
```

## Environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `MONGODB_URL` | Yes | MongoDB connection string for `greenbasket-database`. Shared with the frontend (Better Auth stores users/sessions in the same database). |
| `PORT` | No | API port. Defaults to `5000`. |
| `CLIENT_URL` | No | Frontend origin used by CORS and for redirecting back to the checkout result page. Defaults to `http://localhost:3000`. |
| `IMGBB_API_KEY` | For uploads | imgbb API key used by `/api/uploads/image`. |
| `SSLCOMMERZ_STORE_ID` | For online payment | SSLCommerz store ID. |
| `SSLCOMMERZ_STORE_PASS` | For online payment | SSLCommerz store password. **Backend only** - never sent to the browser or stored in the database. |
| `SSLCOMMERZ_STORE_IS_LIVE` | No | `false` (default) uses `https://sandbox.sslcommerz.com`; `true` uses `https://securepay.sslcommerz.com`. |
| `API_BASE_URL` | Optional | Public HTTPS origin of this API used to build the callback/IPN URLs. Needed when the API sits behind a tunnel or proxy; otherwise the request host is used. |
| `JWT_SECRET` | Yes | Shared secret used to verify the `Authorization: Bearer <jwt>` tokens minted by the frontend (`/api/auth/token`). Must be the exact same value as `JWT_SECRET` in `green-basket/.env`. |

The real `.env` is git-ignored. Commit only `.env.example`.

## Authentication (JWT session verification + roles)

Every protected API route verifies a signed JWT session token sent by the frontend as
`Authorization: Bearer <token>`. Client-supplied ids (`userId`, `managerId`, `adminId`
in the query string or body) are **never** trusted; the caller's identity always comes
from the verified token.

How a request is authenticated (`requireAuth` / `authenticateRequest` in `index.js`):

1. The Next.js frontend keeps the Better Auth session in an httpOnly cookie and calls
   `GET /api/auth/token` on its own origin. That route verifies the Better Auth
   session and signs a 15-minute HS256 JWT with `sub` (user id), `sid` (session id),
   `role`, `email`, `name`, issuer `green-basket` and audience `green-basket-api`
   using the shared `JWT_SECRET`.
2. This API verifies the token with `jose` (`jwtVerify`): signature, `HS256`
   algorithm, issuer, audience and expiry. Missing, malformed, tampered, forged or
   expired tokens get `401`.
3. `sub` and `sid` must be present and valid. The backend loads the Better Auth
   `session` row (`sid`), checks it exists, has not expired and belongs to `sub`, then
   loads the user from the `user` collection.
4. Deactivated accounts (`active: false` or `disabled: true`) are rejected with `403`
   (their sessions are also deleted when an admin deactivates them).
5. The signed `role` claim must still equal the user's role in MongoDB. If the role
   changed, the request gets `401` ("Your account permissions have changed. Please
   sign in again.") so the frontend mints a new token.
6. `requireRole(...roles)` then checks the **database role** loaded in step 3 and
   returns `403` when the caller's role is not allowed on that route.

Role rules:

| Route group | Required JWT role |
| --- | --- |
| `GET /api/admin/*`, `PATCH /api/admin/*`, `POST/PUT/DELETE /api/admin/*` | `admin` |
| `GET /api/manager/*`, `PATCH /api/manager/orders/:id/status` | `manager` |
| `POST /api/products`, `PUT /api/products/:id`, `DELETE /api/products/:id` | `manager` (own store only) |
| `PUT /api/products/:id/image` | `admin` or `manager` (managers: own store only) |
| `GET /api/customers/overview`, `GET /api/customers/orders`, `GET /api/customers/orders/:id`, `PATCH /api/customers/orders/:id/cancel` | `customer` |
| `POST /api/coupons/validate`, `POST /api/payments/initiate`, `POST /api/payments/reconcile` | `customer` |
| `GET/PUT /api/customers/profile` | any signed-in role (customer, manager or admin) |
| `POST /api/uploads/image` | `purpose=profile` is allowed without a token (used by sign-up before an account exists); `purpose=product` requires `admin` or `manager`; other purposes require any signed-in user. An invalid token is always rejected. |
| Public | `GET /`, `GET /products`, `GET /api/payments/config`, SSLCommerz `POST`/`GET` callbacks under `/api/payments/*` |

On the frontend, `src/proxy.js` protects the private pages (`/dashboard/*`,
`/shop/:id`) and sends guests straight to `/sign-in?redirect=<path + query>`; after
login the user returns to that exact page when it is allowed for their role (otherwise
to their role dashboard). Every protected browser request carries the JWT and the
backend rejects any request without a valid one.

## Payment flow (SSLCommerz hosted checkout)

Checkout supports two methods: **SSLCommerz** (the only online gateway) and **Cash on
Delivery**. Any other `paymentMethod` value is rejected with `400` by
`POST /api/payments/initiate`.

### 1. Checkout

1. The checkout page calls `GET /api/payments/config` to learn whether online payment
   is configured and whether it runs in sandbox or live mode.
2. On submit, the page calls `POST /api/payments/initiate` with the customer details,
   cart items, optional coupon code and payment method. The customer identity comes
   from the verified JWT (`req.authUser`), never from the request body. The backend
   re-validates the customer, items, stock, coupon and totals - prices are never
   trusted from the client.
3. For **SSLCommerz** the backend first opens a hosted-checkout session
   (`POST {base}/gwprocess/v4/api.php`) with:
   - `tran_id` - the generated transaction id, unique per order
   - `success_url`, `fail_url`, `cancel_url` - `POST` endpoints on this API
   - `ipn_url` - the server-to-server IPN endpoint on this API
   - the total amount in USD and the customer's delivery address mapped to the
     gateway's billing fields
4. Only after the gateway returns a `GatewayPageURL` does the backend save the order
   and its transaction row, then returns `{ redirectUrl }` so the browser can continue
   to the SSLCommerz payment page. If the gateway cannot start the session, nothing
   is saved and the response is `502`/`503`, so no orphan order is left behind and the
   customer's cart stays intact.

While waiting for the shopper to pay:

| Collection | `status` / `paymentStatus` | `paymentOutcome` |
| --- | --- | --- |
| `orders` | `status: "Pending"`, `paymentStatus: "Unpaid"` | `"pending"` |
| `transactions` | `paymentStatus: "Pending"` | `"pending"` |

The order and transaction also store safe gateway metadata under `paymentGateway`
(`provider`, `mode`, `amount`, `currency`, `initiatedAt`, `gatewayPageUrl`). No
credentials or gateway session keys are stored. Every state change also records the
verification source (`validationSource`) and the last gateway check
(`lastCheckedAt` / `lastGatewayStatus`) so each row keeps a full audit trail.

### 2. Browser callbacks

After the shopper finishes (or leaves) the SSLCommerz page, SSLCommerz POSTs a
form-urlencoded body to one of:

- `POST /api/payments/success`
- `POST /api/payments/fail`
- `POST /api/payments/cancel`

Each handler replies with `303 See Other` to the frontend result page:

```
{CLIENT_URL}/dashboard/customer/checkout/result?status=<outcome>&orderId=<id>&txn=<transactionId>
```

**Success is never trusted from the callback body.** The handler takes `tran_id` and
`val_id`, looks up the order, and calls the SSLCommerz validator API
(`GET {base}/validator/api/validationserverAPI.php`) server-side. The payment is only
accepted when:

- the validation status is `VALID` or `VALIDATED`
- the validated `tran_id` matches the stored transaction id
- the validated amount matches the order total (within `0.01`)
- the validated currency matches the order currency

Outcomes:

| Event | `orders.status` | `orders.paymentStatus` | `paymentOutcome` | `transactions.paymentStatus` |
| --- | --- | --- | --- | --- |
| Validated success | `Confirmed` | `Paid` (sets `paidAt`) | `"success"` | `Paid` |
| Failed payment / invalid validation | `Cancelled` | `Failed` | `"fail"` | `Failed` |
| Cancelled on the gateway page | `Cancelled` | `Unpaid` | `"cancel"` | `Unpaid` |
| Validation / gateway service unreachable | unchanged (`Pending`) | `Unpaid` | stays `"pending"` | stays `Pending` |

- **A validated payment always wins.** Only a `VALID` / `VALIDATED` validator response
  with a matching `tran_id`, amount and currency can move an order to `Paid`. If the
  shopper really did pay after an earlier forged or premature fail/cancel was stored,
  the validated success upgrades that order back to `Confirmed` / `Paid`, clears
  `cancelledAt` / `cancelReason` and the stale failure metadata. Once an order is
  `Paid`, no fail, cancel, forged or replayed callback can ever downgrade it.
- A forged or mismatched success callback marks a pending order `Cancelled` / `Failed`
  with a `paymentGateway.validationReason` and can never mark it `Paid`.
- When the validator cannot be reached, the order stays `pending`; the result page
  shows **Payment Pending** and keeps checking, and a later callback, IPN or status
  refresh finalises it.
- **`fail_url` and `cancel_url` are verified too.** Before applying a fail / cancel
  callback the handler asks SSLCommerz for the real transaction state
  (`GET {base}/validator/api/merchantTransIDvalidationAPI.php`):
  - if the gateway reports `VALID` / `VALIDATED`, the payment is validated through the
    validator API and the order is resolved as a **success** instead;
  - if the gateway is unreachable, nothing is changed - the order stays `pending` for
    the IPN or the result page's status refresh to settle;
  - only when the gateway confirms the transaction was not paid is the fail / cancel
    outcome applied (and only while the order is still `pending`).
- Finalisation uses atomic filters (`paymentOutcome: "pending"` for failures,
  `paymentStatus: { $ne: "Paid" }` for validated success), so repeated or concurrent
  callbacks and IPNs are idempotent.
- A coupon's `usedCount` is incremented exactly once, when the first update actually
  moves an order to `Paid`; failed, cancelled or pending attempts never consume a coupon.

### 3. IPN (server-to-server)

`POST /api/payments/ipn` receives SSLCommerz's Instant Payment Notification. It uses
the same validation and finalisation logic as the browser callbacks (source recorded
as `"ipn"`):

- Any notification carrying a `val_id` goes through the validator API, exactly like
  the browser success callback.
- `status=FAILED` / `CANCELLED` (or any notification without a `val_id`) is
  cross-checked against the gateway transaction-query API first: a gateway-confirmed
  payment is validated and resolved as success, an unreachable gateway returns
  `503 RETRY` so SSLCommerz retries and the order stays `pending`, and only a
  gateway-confirmed unpaid transaction is finalised as failed / cancelled.
- Unknown transactions and already-paid orders are acknowledged and ignored.
- Returns `200 OK` (`text/plain`) once the notification has been handled, or
  `503 RETRY` when the validation / gateway service is temporarily unreachable so
  SSLCommerz can retry.

When testing locally, expose the API with a public HTTPS tunnel and set
`API_BASE_URL=https://<your-tunnel>` so SSLCommerz can reach the callback and IPN URLs.

### 4. Real-time reconciliation

`POST /api/payments/reconcile` with `{ orderId, txn }` lets the result page
check a pending online payment in real time:

- It is scoped to the authenticated customer (JWT `sub` + `orderId` + `transactionId`, SSLCommerz
  orders only) and is read-mostly: it asks SSLCommerz for the transaction state
  (`merchantTransIDvalidationAPI.php`), and only changes the order when the gateway
  reports `VALID` / `VALIDATED`. The `val_id` from the gateway is then verified again
  through the validator API (same checks as the success callback).
- If the order is already `Paid` it returns the saved order with `checked: false`
  without calling SSLCommerz.
- It never fails or cancels a pending order; anything other than a validated payment
  leaves the stored state untouched and simply reports `gatewayStatus`.
- Response: `{ order, gatewayStatus, checked }`. The frontend polls it every ~4 seconds
  while the saved order is `pending`, so the result page switches to **Payment
  Successful** in real time even if the browser callback never reached this server
  (for example on a local machine without a public IPN tunnel).

### 5. Read-only status lookups

`GET /api/payments/success`, `GET /api/payments/fail` and `GET /api/payments/cancel`
never change payment state. They look up the order by `tran_id` / `txn` and redirect
to the result page with the already-stored outcome (or `fail` when no order matches).

### 6. Cash on Delivery

Cash on Delivery skips the gateway entirely: the order and transaction are saved right
away with `status: "Pending"`, `paymentStatus: "Unpaid"`, `paymentOutcome: "success"`,
the coupon (if any) is counted immediately, and the response redirects straight to the
result page with `&method=cod`. The cart is cleared only when the result page reports
success; failed and cancelled SSLCommerz attempts leave the cart untouched.

### 7. Payment-aware order updates

Online payments cannot be bypassed through the dashboards either:

- **Store manager** (`PATCH /api/manager/orders/:id/status`): an unpaid SSLCommerz
  order can only be cancelled - any attempt to move it to `Confirmed`, `Processing`,
  `Ready for Delivery`, `Out for Delivery` or `Delivered` returns `400` (`"... hasn't
  been paid yet. Only paid SSLCommerz orders can be moved to ..."`). Cancelling an
  unpaid online order also marks the order and transaction `paymentStatus: "Unpaid"`,
  `paymentOutcome: "cancel"` (and never cancels one that was paid in the meantime).
  Cash on Delivery orders follow the normal status flow.
- **Customer** (`PATCH /api/customers/orders/:id/cancel`): for an online order that is
  not yet confirmed paid, the backend checks the real gateway state first. If the
  payment has already been received it returns `409` ("Payment has already been
  received for this order, so it is confirmed and can no longer be cancelled.").
  Otherwise cancelling sets the order and transaction to `Cancelled` / `Unpaid` /
  `paymentOutcome: "cancel"`. A later validated payment can still upgrade the order to
  `Paid` if the shopper actually completed the payment.

### Result page

The frontend result page (`/dashboard/customer/checkout/result`) reads the saved order
from the API and displays the final state: outcome title, order status badge, payment
status badge, transaction id, gateway transaction id (`bankTranId`), card type, paid
time, gateway message for failures, and the order summary. The URL `status` parameter
is never used to decide the outcome - only the saved order's `paymentOutcome` is. On
success the cart is cleared. While an SSLCommerz order is `pending`, the page polls
`POST /api/payments/reconcile` automatically (and on tab focus) and the **Refresh
Status** button triggers the same check immediately; the page updates to the final
outcome as soon as SSLCommerz confirms it.

## SSLCommerz configuration

```env
SSLCOMMERZ_STORE_ID=your_store_id
SSLCOMMERZ_STORE_PASS=your_store_password
SSLCOMMERZ_STORE_IS_LIVE=false
```

- `SSLCOMMERZ_STORE_IS_LIVE=false` selects the sandbox (`https://sandbox.sslcommerz.com`).
- `SSLCOMMERZ_STORE_IS_LIVE=true` selects live payments (`https://securepay.sslcommerz.com`).
- The frontend only shows the mode badge (`TEST MODE (SANDBOX)` or `Live`) and disables
  the SSLCommerz option if the backend reports it as not configured.
- If credentials are missing, `POST /api/payments/initiate` with SSLCommerz returns
  `503` and asks the shopper to use Cash on Delivery.

### Sandbox test payment

1. Keep `SSLCOMMERZ_STORE_IS_LIVE=false` and restart the server.
2. At checkout choose **SSLCommerz**, fill in the delivery form and place the order.
3. On the SSLCommerz sandbox page pay with the test VISA card:
   - Card number: `4111 1111 1111 1111`
   - Expiry: any future date (for example `12/30`)
   - CVC: `111`
4. On the OTP page enter `123456`:
   - **Success** completes the payment and posts to `/api/payments/success`.
   - **Failed** posts to `/api/payments/fail`; the order is cancelled as `Failed` and
     the coupon is not consumed.

Expected result after **Success**: the result page shows **Payment Successful!** with
status `Confirmed` / `Paid`, the gateway transaction id and card type, the cart badge
drops to 0, and the order appears as `Paid` in the customer orders page, admin
transactions page and admin overview. If you leave the result page open while paying
in another tab, it switches from **Payment Pending** to **Payment Successful** on its
own within a few seconds.

## API overview

| Area | Endpoints | Auth |
| --- | --- | --- |
| Auth | `GET /api/auth/token` (served by the Next.js frontend) mints the short-lived JWT for the current Better Auth session | Better Auth session cookie |
| Payments | `GET /api/payments/config`, `POST /api/payments/success\|fail\|cancel`, `POST /api/payments/ipn`, `GET /api/payments/success\|fail\|cancel` | Public (gateway callbacks are verified server-side) |
| Payments (customer actions) | `POST /api/payments/initiate`, `POST /api/payments/reconcile` | Customer JWT (identity taken from the token) |
| Coupons | `POST /api/coupons/validate` | Customer JWT |
| Customer | `GET /api/customers/overview`, `GET /api/customers/orders`, `GET /api/customers/orders/:id`, `PATCH /api/customers/orders/:id/cancel` | Customer JWT |
| Profile | `GET/PUT /api/customers/profile` | Any signed-in role JWT |
| Store manager | `GET /api/manager/overview`, `GET /api/manager/products`, `GET /api/manager/orders`, `PATCH /api/manager/orders/:id/status`, `POST/PUT/DELETE /api/products` | Manager JWT (products limited to the manager's own store) |
| Admin | `GET /api/admin/overview`, users, managers, stores, products, orders, transactions and coupons management endpoints under `/api/admin/*` | Admin JWT |
| Uploads | `POST /api/uploads/image` (profile uploads allowed for guests during sign-up; product uploads need admin/manager JWT), `PUT /api/products/:id/image` (admin or manager JWT) | See Authentication section |
| Storefront | `GET /`, `GET /products` | Public |

Order statuses used by the manager dashboard: **Pending, Confirmed, Processing, Ready
for Delivery, Out for Delivery, Delivered, Cancelled**.

## Project structure

```
green-basket-server/
├── index.js          # Express API: storefront, dashboards, SSLCommerz payments
├── seed-orders.js    # Optional seeded orders for dashboard lists
├── .env.example      # Documented environment variables (no secrets)
└── package.json
```

## Security notes

- Every protected API call requires a valid, short-lived HS256 JWT minted from a live
  Better Auth session. Tokens are verified for signature, issuer, audience and expiry,
  then checked against the session row, the active user account and the user's real
  role in MongoDB. Browser-supplied ids (`userId`, `managerId`, `adminId`) are ignored,
  and role changes or deactivated accounts invalidate existing tokens/sessions.
- Store credentials live only in the git-ignored `.env` on this server.
- Payment success always requires server-side validation with SSLCommerz; callback
  fields such as `status`, `amount` or `currency` from the browser POST are not trusted.
- Forged, mismatched or late callbacks and IPNs cannot mark an order paid or overwrite
  a finalised outcome. Only a validated payment can mark an order `Paid`, and the
  order owner / store manager dashboards cannot advance or cancel a paid order out of
  the payment records or fulfil an unpaid online order.
- `GET` payment endpoints are read-only and cannot change state; `POST
  /api/payments/reconcile` can only upgrade an order to `Paid` after the same
  gateway validation as a success callback.
- No secret, gateway session key or store password is ever returned by an API
  response or written to logs.
