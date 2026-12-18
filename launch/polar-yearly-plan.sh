#!/bin/bash
# Adds the $49/year Pro plan to the asc-mcp Polar org and to the existing
# checkout link, then tells the license worker to accept it. Safe to re-run:
# it reuses a yearly product that already exists. Touches no subscription.
set -euo pipefail
cd "$(dirname "$0")/.."
T=$(cat /Volumes/T7/Projects/.polar-token)
API=https://api.polar.sh/v1
MONTHLY=7cd3dd0b-7ee2-43db-a920-f7d4371f9d9a
LINK=5bc67e31-4521-46da-983d-8abcd00e40ed
DESC='Every Pro tool in the App Store Connect MCP server: metadata, screenshots, builds, TestFlight, in-app purchases and subscriptions, release preflight, submission and release, plus review and sales reports. One licence key, used on your own machine with your own App Store Connect API key.'

# JSON bodies come from quoted heredocs: macOS /bin/bash 3.2 brace-expands
# JSON nested in "$(python3 -c "...")" and split it into broken calls (18 Dec).
export DESC MONTHLY
yearly_body() { python3 - <<'PY'
import json, os
print(json.dumps({"name": "App Store Connect MCP Pro, yearly",
  "description": os.environ["DESC"] + " Billed once a year. Cancel any time.",
  "recurring_interval": "year",
  "prices": [{"amount_type": "fixed", "price_amount": 4900, "price_currency": "usd"}]}))
PY
}
monthly_body() { python3 - <<'PY'
import json, os
print(json.dumps({"description": os.environ["DESC"] + " Billed monthly. Cancel any time."}))
PY
}
link_body() { YEARLY="$YEARLY" python3 - <<'PY'
import json, os
print(json.dumps({"products": [os.environ["MONTHLY"], os.environ["YEARLY"]]}))
PY
}

YEARLY=$(curl -fsS -H "Authorization: Bearer $T" "$API/products/?limit=100&is_archived=false" |
  python3 -c 'import json,sys; print(next((p["id"] for p in json.load(sys.stdin)["items"] if p.get("recurring_interval")=="year"), ""))')
if [ -z "$YEARLY" ]; then
  YEARLY=$(curl -fsS -X POST -H "Authorization: Bearer $T" -H "Content-Type: application/json" "$API/products/" -d "$(yearly_body)" |
    python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')
  echo "created yearly product $YEARLY"
else
  echo "yearly product exists: $YEARLY"
fi

# The monthly product description still said "all 40 tools".
curl -fsS -X PATCH -H "Authorization: Bearer $T" -H "Content-Type: application/json" "$API/products/$MONTHLY" \
  -d "$(monthly_body)" >/dev/null
echo "monthly description refreshed"

# Both plans on the one checkout link every surface already uses.
curl -fsS -X PATCH -H "Authorization: Bearer $T" -H "Content-Type: application/json" "$API/checkout-links/$LINK" \
  -d "$(link_body)" |
  python3 -c 'import json,sys; d=json.load(sys.stdin); print("checkout link products:", [p["id"] for p in d["products"]])'

# The worker accepts webhooks only for its own products.
cd license-worker
printf '%s' "$YEARLY" | npx wrangler secret put POLAR_EXTRA_PRODUCT_IDS
echo "done: yearly plan $YEARLY is on sale and the worker accepts it"
