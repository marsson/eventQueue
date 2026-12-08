# Book Management System (BMS) — Event Queue demo

A stateless Heroku app that plays the external **system of reference** for books, so you can demo
both directions of the Event Queue framework against the `demo/` package (`Book__c`,
`BookInboundCommand`, `BookOutboundCommand`, `BookRestController`).

No database and no npm dependencies. The activity feed and chaos settings live in dyno memory and
reset on restart (Heroku cycles dynos about once a day). Run a **single dyno**.

```
              OUTBOUND  (BOOK_OUTBOUND_SERVICE)
 Book__c insert ──► BookTrigger ──► Queue__c ──► BookOutboundCommand
   (no ExternalId)                                     │  callout:BookOutboundHeroku
                                                       ▼
                                             BMS  POST /api/books
                                                       │ 200 {…, externalId: "BMS-…"}
                                                       ▼
                                   Book__c.ExternalId__c updated (processResult)

              INBOUND  (BOOK_INBOUND_SERVICE)
 BMS UI "Publish" ──► OAuth client credentials ──► POST /services/apexrest/api/books
                                                       ▼
                         BookRestController ──► Queue__c ──► BookInboundCommand ──► Book__c insert
                         (has ExternalId, so BookTrigger does not echo it back out)
```

## Endpoints

| Route | Used by | Purpose |
| --- | --- | --- |
| `POST /api/books` | Salesforce (named credential) | Catalogues a book and returns it with `externalId`. Returns **200**, because `BaseRestProxy` treats anything else as an error. |
| `GET /` | You | Demo console: publish books to SF, chaos controls, live activity feed |
| `GET /health` | Heroku / you | Liveness |

## Demo scenarios

| Scenario | How | What to show in Salesforce |
| --- | --- | --- |
| Happy outbound | Create a `Book__c` without ExternalId | Queue__c `BOOK_OUTBOUND_SERVICE` → DELIVERED, request/response attachments, ExternalId filled in |
| Outage + retry | Toggle **Simulate outage**, create a book, then toggle it off | Event goes ERROR with stack trace; retry job (or manual reprocess) delivers it |
| Flaky partner | Failure rate 30–50%, create several books | Mixed DELIVERED / ERROR, retry counter climbing |
| Business rejection | Book title containing `REJECT` (or no author) | ERROR with the 422 validation body in the response |
| Slow partner | Latency 5000–10000 ms | Event stays in processing; the callout is async and does not block the user |
| Happy inbound | **Publish book** / **Publish batch** | `BOOK_INBOUND_SERVICE` events → Book__c rows created with `BMS-…` ExternalId |
| Inbound failure | **Publish duplicate** | The REST call returns 200, but the event errors on the unique `ExternalId__c`, so the failure is captured instead of lost |

## Setup

### 1. Deploy to Heroku

The app lives in a subfolder of this repo, so push just that folder:

```bash
brew install heroku/brew/heroku      # if the CLI isn't installed
heroku login
heroku create <your-bms-app>          # e.g. eventqueue-bms
git subtree push --prefix heroku-bms heroku master
heroku ps:scale web=1
```

Optional protection (recommended if the URL is public):

```bash
heroku config:set BMS_UI_PASSWORD=<pwd>                     # console login: user "demo"
heroku config:set BMS_BASIC_USER=sf BMS_BASIC_PASS=<pwd>    # required on POST /api/books
```

### 2. Outbound: point the named credential at Heroku

Update `demo/main/default/namedCredentials/BookOutboundHeroku.namedCredential-meta.xml`:
`<endpoint>https://<your-bms-app>.herokuapp.com/api/books</endpoint>`

If you set `BMS_BASIC_USER/PASS`, change the credential to `principalType=NamedUser`,
`protocol=Password`, and enter the username and password in Setup. Passwords are not deployable
metadata.

### 3. Inbound: let BMS call Salesforce (client credentials flow)

1. Setup → **External Client App Manager** (or App Manager → New Connected App)
   - Enable OAuth, callback `https://localhost/callback` (not used), scope **api**
   - Enable **Client Credentials Flow**
   - Policies → **Run As** = an integration user
2. The run-as user needs: the `Event_Queue_Running_User` permission set, Apex class access to
   `BookRestController`, and create/edit on `Book__c` plus its fields.
3. Configure Heroku with the **My Domain** URL. `login.salesforce.com` does not work for this flow.

```bash
heroku config:set \
  SF_LOGIN_URL=https://<mydomain>.my.salesforce.com \
  SF_CLIENT_ID=<consumer key> \
  SF_CLIENT_SECRET=<consumer secret>
```

Click **Test SF connection** in the console to verify.

## Run locally

```bash
cd heroku-bms
PORT=5000 node server.js     # http://localhost:5000
```

Salesforce can't reach `localhost` for outbound calls, so use an `ngrok http 5000` URL in the named
credential if you want to test outbound locally.

## Environment variables

| Var | Required | Notes |
| --- | --- | --- |
| `SF_LOGIN_URL` | inbound | My Domain URL |
| `SF_CLIENT_ID` / `SF_CLIENT_SECRET` | inbound | Connected / External Client App |
| `SF_BOOKS_PATH` | no | Defaults to `/services/apexrest/api/books` (prefix with the namespace if installed from a namespaced package) |
| `BMS_UI_PASSWORD` | no | Protects the console (basic auth, user `demo`) |
| `BMS_BASIC_USER` / `BMS_BASIC_PASS` | no | Protects `POST /api/books` |
