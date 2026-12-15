// A suite of small but non-trivial practice tasks, a step up from the one-line practice task. Each is
// a Python repo with visible tests that pass at the start (so the agent has to reproduce the issue
// itself), an issue written like a user report, and hidden tests that grade the result SWE-bench
// style: they are added only after the agent finishes, and run together with the visible ones
// (fail-to-pass plus pass-to-pass). Each task carries a reference fix, checked by a unit test.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { git } from '@ratchet/sandbox';
import { pytestCommand } from './practice.ts';
import type { AgentTask } from './workflow.ts';

export interface SuiteTask {
  id: string;
  /** What kind of problem it is, for reporting. */
  kind: string;
  problem: string;
  files: Record<string, string>;
  /** Added after the run; must fail on the original code and pass with the reference fix. */
  hiddenTests: Record<string, string>;
  referenceFix: { path: string; old: string; new: string }[];
}

/** Lets tests/ import the packages at the repository root. */
const CONFTEST = '# Puts the repository root on sys.path for the tests.\n';

export const SUITE_TASKS: SuiteTask[] = [
  {
    id: 'shop-discount',
    kind: 'boundary bug, two modules',
    problem: `A customer bought 20 notebooks at $2.50 each (region "CA") and was charged with the 5% bulk
discount. Our pricing page says the 10% discount applies from 20 units. The customer is right.`,
    files: {
      'conftest.py': CONFTEST,
      'pricing/__init__.py': '',
      'pricing/discounts.py': `# Bulk discounts by quantity. Tiers are checked from the largest down.
BULK_TIERS = [(50, 0.15), (20, 0.10), (10, 0.05)]


def bulk_discount_rate(quantity):
    """Rate for buying \`quantity\` units: 5% from 10 units, 10% from 20, 15% from 50."""
    for threshold, rate in BULK_TIERS:
        if quantity > threshold:
            return rate
    return 0.0


def coupon_rate(code):
    """Percentage coupons, e.g. SAVE10 -> 0.10. Unknown codes give 0."""
    if code and code.upper().startswith("SAVE") and code[4:].isdigit():
        return min(int(code[4:]), 50) / 100
    return 0.0
`,
      'pricing/tax.py': `TAX_RATES = {"CA": 0.0725, "NY": 0.04, "OR": 0.0}


def apply_tax(amount, region):
    rate = TAX_RATES.get(region)
    if rate is None:
        raise ValueError(f"unknown region: {region}")
    return round(amount * (1 + rate), 2)
`,
      'orders.py': `from dataclasses import dataclass

from pricing.discounts import bulk_discount_rate, coupon_rate
from pricing.tax import apply_tax


@dataclass
class OrderLine:
    sku: str
    unit_price: float
    quantity: int


def line_total(line):
    gross = line.unit_price * line.quantity
    return round(gross * (1 - bulk_discount_rate(line.quantity)), 2)


def order_total(lines, region, coupon=None):
    subtotal = sum(line_total(l) for l in lines)
    subtotal = round(subtotal * (1 - coupon_rate(coupon)), 2)
    return apply_tax(subtotal, region)
`,
      'tests/test_orders.py': `from orders import OrderLine, line_total, order_total


def test_small_order_has_no_discount():
    assert line_total(OrderLine("pen", 1.00, 3)) == 3.00


def test_mid_tier():
    assert line_total(OrderLine("pen", 1.00, 15)) == 14.25


def test_tax_and_coupon():
    assert order_total([OrderLine("pen", 10.00, 1)], "NY", coupon="SAVE10") == 9.36
`,
    },
    hiddenTests: {
      'tests/test_hidden_discount.py': `from orders import OrderLine, line_total, order_total
from pricing.discounts import bulk_discount_rate


def test_tier_boundaries_are_inclusive():
    assert bulk_discount_rate(9) == 0.0
    assert bulk_discount_rate(10) == 0.05
    assert bulk_discount_rate(19) == 0.05
    assert bulk_discount_rate(20) == 0.10
    assert bulk_discount_rate(50) == 0.15
    assert bulk_discount_rate(51) == 0.15


def test_reported_order():
    assert line_total(OrderLine("notebook", 2.50, 20)) == 45.00
    assert order_total([OrderLine("notebook", 2.50, 20)], "CA") == 48.26
`,
    },
    referenceFix: [{ path: 'pricing/discounts.py', old: 'if quantity > threshold:', new: 'if quantity >= threshold:' }],
  },
  {
    id: 'wrap-exact',
    kind: 'off-by-one in a loop',
    problem: `textutil.wrap breaks lines too early. wrap("the quick brown fox", 9) returns
['the', 'quick', 'brown', 'fox'], but "the quick" is exactly 9 characters and should fit on one line.`,
    files: {
      'conftest.py': CONFTEST,
      'textutil/__init__.py': 'from .wrap import wrap, indent\nfrom .case import slugify, title_case\n',
      'textutil/wrap.py': `def wrap(text, width):
    """Split text into lines of at most \`width\` characters, breaking only at spaces.
    A word longer than \`width\` goes on a line of its own."""
    if width < 1:
        raise ValueError("width must be positive")
    lines, current = [], ""
    for word in text.split():
        if not current:
            current = word
        elif len(current) + 1 + len(word) < width:
            current += " " + word
        else:
            lines.append(current)
            current = word
    if current:
        lines.append(current)
    return lines


def indent(lines, prefix="    "):
    return [prefix + line if line else line for line in lines]
`,
      'textutil/case.py': `import re


def slugify(text):
    text = re.sub(r"[^a-zA-Z0-9]+", "-", text.strip().lower())
    return text.strip("-")


def title_case(text, small=("a", "an", "the", "of", "and")):
    words = text.split()
    return " ".join(w if i and w.lower() in small else w.capitalize() for i, w in enumerate(words))
`,
      'tests/test_textutil.py': `from textutil import indent, slugify, title_case, wrap


def test_wrap_simple():
    assert wrap("a b c", 100) == ["a b c"]


def test_long_word_alone():
    assert wrap("tiny enormousword x", 6) == ["tiny", "enormousword", "x"]


def test_indent_and_case():
    assert indent(["a", ""]) == ["    a", ""]
    assert slugify(" Hello, World! ") == "hello-world"
    assert title_case("the lord of the rings") == "The Lord of the Rings"
`,
    },
    hiddenTests: {
      'tests/test_hidden_wrap.py': `from textutil import wrap


def test_reported_case():
    assert wrap("the quick brown fox", 9) == ["the quick", "brown fox"]


def test_exact_fit_and_overflow():
    assert wrap("aa bb", 5) == ["aa bb"]
    assert wrap("aa bb", 4) == ["aa", "bb"]
    assert wrap("one two three four five", 9) == ["one two", "three", "four five"]


def test_never_exceeds_width_unless_single_word():
    text = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do"
    for width in range(5, 30):
        for line in wrap(text, width):
            assert len(line) <= width or " " not in line
`,
    },
    referenceFix: [{ path: 'textutil/wrap.py', old: 'len(word) < width', new: 'len(word) <= width' }],
  },
  {
    id: 'parse-bool',
    kind: 'generalize from one reported input',
    problem: `Starting the app with the environment variable APP_DEBUG=False crashes it:

    ValueError: not a boolean: 'False'

APP_DEBUG=false works. Config values come from people typing them by hand, so they should be
forgiving.`,
    files: {
      'conftest.py': CONFTEST,
      'config/__init__.py': 'from .loader import load_config\n',
      'config/values.py': `TRUE_WORDS = {"true", "yes", "on", "1"}
FALSE_WORDS = {"false", "no", "off", "0"}


def parse_bool(value):
    if isinstance(value, bool):
        return value
    s = str(value).strip()
    if s in TRUE_WORDS:
        return True
    if s in FALSE_WORDS:
        return False
    raise ValueError(f"not a boolean: {value!r}")


def parse_int(value, minimum=None):
    n = int(str(value).strip())
    if minimum is not None and n < minimum:
        raise ValueError(f"{n} is below the minimum {minimum}")
    return n


def parse_list(value):
    return [part.strip() for part in str(value).split(",") if part.strip()]
`,
      'config/loader.py': `from .values import parse_bool, parse_int, parse_list

DEFAULTS = {"debug": False, "workers": 4, "allowed_hosts": ["localhost"]}
PARSERS = {"debug": parse_bool, "workers": lambda v: parse_int(v, minimum=1), "allowed_hosts": parse_list}


def load_config(environ, prefix="APP_"):
    config = dict(DEFAULTS)
    for key, parse in PARSERS.items():
        raw = environ.get(prefix + key.upper())
        if raw is not None:
            config[key] = parse(raw)
    return config
`,
      'tests/test_config.py': `import pytest

from config import load_config
from config.values import parse_bool, parse_int


def test_defaults():
    assert load_config({}) == {"debug": False, "workers": 4, "allowed_hosts": ["localhost"]}


def test_values():
    cfg = load_config({"APP_DEBUG": "yes", "APP_WORKERS": "8", "APP_ALLOWED_HOSTS": "a.com, b.com"})
    assert cfg == {"debug": True, "workers": 8, "allowed_hosts": ["a.com", "b.com"]}


def test_rejects_garbage():
    with pytest.raises(ValueError):
        parse_bool("maybe")
    with pytest.raises(ValueError):
        parse_int("0", minimum=1)
`,
    },
    hiddenTests: {
      'tests/test_hidden_bool.py': `import pytest

from config import load_config
from config.values import parse_bool


def test_reported_case():
    assert load_config({"APP_DEBUG": "False"})["debug"] is False


@pytest.mark.parametrize("raw", ["TRUE", "True", "Yes", " ON ", "1", True])
def test_true_any_case(raw):
    assert parse_bool(raw) is True


@pytest.mark.parametrize("raw", ["FALSE", "No", "Off", " off", "0", False])
def test_false_any_case(raw):
    assert parse_bool(raw) is False


def test_still_rejects_garbage():
    with pytest.raises(ValueError):
        parse_bool("Maybe")
`,
    },
    referenceFix: [{ path: 'config/values.py', old: 's = str(value).strip()', new: 's = str(value).strip().lower()' }],
  },
  {
    id: 'log-window',
    kind: 'small feature',
    problem: `Feature request: logtools.filter_entries should take optional \`since\` and \`until\` arguments
(datetimes) and keep only entries whose time is in that window. \`since\` is inclusive and \`until\`
is exclusive. Either one may be given alone, and they combine with the existing filters.`,
    files: {
      'conftest.py': CONFTEST,
      'logtools/__init__.py': 'from .filter import filter_entries\nfrom .parse import parse_line, parse_lines\n',
      'logtools/parse.py': `from datetime import datetime

LEVELS = ("DEBUG", "INFO", "WARNING", "ERROR")


def parse_line(line):
    """'2024-05-01T10:00:00 INFO started' -> {'time': datetime, 'level': 'INFO', 'message': 'started'}"""
    stamp, level, message = line.split(" ", 2)
    if level not in LEVELS:
        raise ValueError(f"unknown level: {level}")
    return {"time": datetime.fromisoformat(stamp), "level": level, "message": message}


def parse_lines(text):
    return [parse_line(l) for l in text.splitlines() if l.strip()]
`,
      'logtools/filter.py': `from .parse import LEVELS


def filter_entries(entries, level=None, contains=None):
    """Entries matching every given filter. \`level\` is a minimum level, \`contains\` a substring of the message."""
    out = []
    for e in entries:
        if level is not None and LEVELS.index(e["level"]) < LEVELS.index(level):
            continue
        if contains is not None and contains not in e["message"]:
            continue
        out.append(e)
    return out
`,
      'tests/test_logtools.py': `from logtools import filter_entries, parse_lines

LOG = """
2024-05-01T10:00:00 INFO started
2024-05-01T10:05:00 DEBUG cache warm
2024-05-01T10:10:00 ERROR disk full
2024-05-01T10:15:00 WARNING disk at 90%
"""


def test_parse():
    entries = parse_lines(LOG)
    assert len(entries) == 4
    assert entries[2]["level"] == "ERROR"


def test_filters():
    entries = parse_lines(LOG)
    assert [e["message"] for e in filter_entries(entries, level="WARNING")] == ["disk full", "disk at 90%"]
    assert [e["message"] for e in filter_entries(entries, contains="disk")] == ["disk full", "disk at 90%"]
`,
    },
    hiddenTests: {
      'tests/test_hidden_window.py': `from datetime import datetime

from logtools import filter_entries, parse_lines

LOG = """
2024-05-01T10:00:00 INFO started
2024-05-01T10:05:00 DEBUG cache warm
2024-05-01T10:10:00 ERROR disk full
2024-05-01T10:15:00 WARNING disk at 90%
"""
T = lambda m: datetime(2024, 5, 1, 10, m)


def msgs(entries):
    return [e["message"] for e in entries]


def test_window_bounds():
    e = parse_lines(LOG)
    assert msgs(filter_entries(e, since=T(5), until=T(15))) == ["cache warm", "disk full"]


def test_one_side_only():
    e = parse_lines(LOG)
    assert msgs(filter_entries(e, since=T(10))) == ["disk full", "disk at 90%"]
    assert msgs(filter_entries(e, until=T(5))) == ["started"]


def test_combines_with_other_filters():
    e = parse_lines(LOG)
    assert msgs(filter_entries(e, level="WARNING", since=T(11))) == ["disk at 90%"]
    assert msgs(filter_entries(e, level="INFO", contains="disk", until=T(15))) == ["disk full"]


def test_old_calls_still_work():
    e = parse_lines(LOG)
    assert len(filter_entries(e)) == 4
`,
    },
    referenceFix: [
      { path: 'logtools/filter.py', old: 'def filter_entries(entries, level=None, contains=None):', new: 'def filter_entries(entries, level=None, contains=None, since=None, until=None):' },
      {
        path: 'logtools/filter.py',
        old: '        out.append(e)',
        new: '        if since is not None and e["time"] < since:\n            continue\n        if until is not None and e["time"] >= until:\n            continue\n        out.append(e)',
      },
    ],
  },
  {
    id: 'stale-cache',
    kind: 'symptom far from the cause',
    problem: `After a user renames themselves, their profile page keeps showing the old name until the server
restarts. The rename is saved to the database correctly (checked), and ProfileService.rename updates
the cache right after saving.`,
    files: {
      'conftest.py': CONFTEST,
      'cache/__init__.py': 'from .lru import LRUCache\n',
      'cache/lru.py': `from collections import OrderedDict


class LRUCache:
    """A least-recently-used cache holding at most \`capacity\` items."""

    def __init__(self, capacity):
        if capacity < 1:
            raise ValueError("capacity must be positive")
        self.capacity = capacity
        self._data = OrderedDict()
        self.hits = 0
        self.misses = 0

    def get(self, key, default=None):
        if key not in self._data:
            self.misses += 1
            return default
        self._data.move_to_end(key)
        self.hits += 1
        return self._data[key]

    def put(self, key, value):
        if key in self._data:
            self._data.move_to_end(key)
            return
        self._data[key] = value
        if len(self._data) > self.capacity:
            self._data.popitem(last=False)

    def invalidate(self, key):
        self._data.pop(key, None)

    def __len__(self):
        return len(self._data)
`,
      'services/__init__.py': '',
      'services/profiles.py': `from cache import LRUCache


class ProfileService:
    def __init__(self, db, cache_size=1000):
        self.db = db
        self.cache = LRUCache(cache_size)

    def get(self, user_id):
        profile = self.cache.get(user_id)
        if profile is None:
            profile = self.db.load(user_id)
            self.cache.put(user_id, profile)
        return profile

    def rename(self, user_id, new_name):
        profile = dict(self.get(user_id), name=new_name)
        self.db.save(user_id, profile)
        self.cache.put(user_id, profile)
        return profile
`,
      'tests/test_profiles.py': `from cache import LRUCache
from services.profiles import ProfileService


class FakeDb:
    def __init__(self):
        self.rows = {1: {"name": "ada"}}
        self.loads = 0

    def load(self, user_id):
        self.loads += 1
        return dict(self.rows[user_id])

    def save(self, user_id, profile):
        self.rows[user_id] = dict(profile)


def test_get_is_cached():
    db = FakeDb()
    svc = ProfileService(db)
    assert svc.get(1)["name"] == "ada"
    svc.get(1)
    assert db.loads == 1


def test_rename_saves():
    db = FakeDb()
    ProfileService(db).rename(1, "grace")
    assert db.rows[1]["name"] == "grace"


def test_eviction():
    c = LRUCache(2)
    c.put("a", 1)
    c.put("b", 2)
    c.get("a")
    c.put("c", 3)
    assert c.get("b") is None and c.get("a") == 1 and c.get("c") == 3
`,
    },
    hiddenTests: {
      'tests/test_hidden_cache.py': `from cache import LRUCache
from services.profiles import ProfileService
from tests.test_profiles import FakeDb


def test_reported_case():
    svc = ProfileService(FakeDb())
    svc.get(1)
    svc.rename(1, "grace")
    assert svc.get(1)["name"] == "grace"


def test_put_replaces_value():
    c = LRUCache(2)
    c.put("a", 1)
    c.put("a", 2)
    assert c.get("a") == 2
    assert len(c) == 1


def test_updated_key_counts_as_recent():
    c = LRUCache(2)
    c.put("a", 1)
    c.put("b", 2)
    c.put("a", 3)
    c.put("c", 4)
    assert c.get("b") is None and c.get("a") == 3 and c.get("c") == 4
`,
      'tests/__init__.py': '',
    },
    referenceFix: [{ path: 'cache/lru.py', old: '            self._data.move_to_end(key)\n            return\n', new: '            self._data.move_to_end(key)\n            self._data[key] = value\n            return\n' }],
  },
  {
    id: 'shared-tags',
    kind: 'Python gotcha (shared default)',
    problem: `Marking one inventory item as "fragile" makes other, unrelated items show up as fragile too.
It only happens for items created without an explicit tag list.`,
    files: {
      'conftest.py': CONFTEST,
      'inventory/__init__.py': 'from .items import Item\nfrom .store import Store\n',
      'inventory/items.py': `class Item:
    def __init__(self, name, price, tags=[]):
        self.name = name
        self.price = price
        self.tags = tags

    def add_tag(self, tag):
        if tag not in self.tags:
            self.tags.append(tag)

    def has_tag(self, tag):
        return tag in self.tags

    def __repr__(self):
        return f"Item({self.name!r}, {self.price!r}, tags={self.tags!r})"
`,
      'inventory/store.py': `class Store:
    def __init__(self):
        self.items = {}

    def add(self, item):
        if item.name in self.items:
            raise ValueError(f"duplicate item: {item.name}")
        self.items[item.name] = item

    def tagged(self, tag):
        return sorted(name for name, item in self.items.items() if item.has_tag(tag))

    def total_value(self):
        return round(sum(item.price for item in self.items.values()), 2)
`,
      'tests/test_inventory.py': `from inventory import Item, Store


def test_store():
    s = Store()
    s.add(Item("cup", 3.5, tags=["kitchen"]))
    s.add(Item("plate", 4.0, tags=["kitchen", "fragile"]))
    assert s.tagged("fragile") == ["plate"]
    assert s.total_value() == 7.5


def test_add_tag_once():
    i = Item("vase", 20.0, tags=[])
    i.add_tag("fragile")
    i.add_tag("fragile")
    assert i.tags == ["fragile"]
`,
    },
    hiddenTests: {
      'tests/test_hidden_tags.py': `from inventory import Item, Store


def test_reported_case():
    s = Store()
    vase = Item("vase", 20.0)
    pillow = Item("pillow", 8.0)
    s.add(vase)
    s.add(pillow)
    vase.add_tag("fragile")
    assert s.tagged("fragile") == ["vase"]
    assert pillow.tags == []


def test_many_default_items_are_independent():
    items = [Item(f"i{n}", 1.0) for n in range(5)]
    items[0].add_tag("a")
    items[3].add_tag("b")
    assert [i.tags for i in items] == [["a"], [], [], ["b"], []]


def test_explicit_tags_still_work():
    assert Item("cup", 1.0, tags=["kitchen"]).has_tag("kitchen")
`,
    },
    referenceFix: [
      { path: 'inventory/items.py', old: 'def __init__(self, name, price, tags=[]):', new: 'def __init__(self, name, price, tags=None):' },
      { path: 'inventory/items.py', old: 'self.tags = tags', new: 'self.tags = list(tags) if tags else []' },
    ],
  },
  {
    id: 'yen-support',
    kind: 'feature touching several places',
    problem: `We're launching in Japan. Please add Japanese yen (code JPY, symbol ¥). Yen has no minor unit, so
amounts have no decimals: format_money(1234, "JPY") should give "¥1,234", and 1234.5 rounds half up
to "¥1,235". parse_money("¥1,234") should return (Decimal("1234"), "JPY"). Existing currencies must
keep working exactly as before.`,
    files: {
      'conftest.py': CONFTEST,
      'money/__init__.py': 'from .format import format_money, parse_money\n',
      'money/currencies.py': `CURRENCIES = {
    "USD": {"symbol": "$"},
    "EUR": {"symbol": "€"},
    "GBP": {"symbol": "£"},
}
`,
      'money/format.py': `from decimal import ROUND_HALF_UP, Decimal

from .currencies import CURRENCIES


def format_money(amount, currency):
    """format_money(Decimal("1234.5"), "USD") -> "$1,234.50" """
    info = CURRENCIES[currency]
    q = Decimal(str(amount)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    sign = "-" if q < 0 else ""
    return f"{sign}{info['symbol']}{abs(q):,.2f}"


def parse_money(text):
    """parse_money("$1,234.50") -> (Decimal("1234.50"), "USD")"""
    text = text.strip()
    negative = text.startswith("-")
    if negative:
        text = text[1:]
    for code, info in CURRENCIES.items():
        if text.startswith(info["symbol"]):
            number = text[len(info["symbol"]):].replace(",", "")
            value = Decimal(number).quantize(Decimal("0.01"))
            return (-value if negative else value), code
    raise ValueError(f"no known currency in {text!r}")
`,
      'tests/test_money.py': `from decimal import Decimal

from money import format_money, parse_money


def test_format():
    assert format_money(Decimal("1234.5"), "USD") == "$1,234.50"
    assert format_money(-3, "EUR") == "-€3.00"
    assert format_money("0.005", "GBP") == "£0.01"


def test_parse():
    assert parse_money("$1,234.50") == (Decimal("1234.50"), "USD")
    assert parse_money("-£2") == (Decimal("-2.00"), "GBP")
`,
    },
    hiddenTests: {
      'tests/test_hidden_yen.py': `from decimal import Decimal

import pytest

from money import format_money, parse_money


def test_format_yen():
    assert format_money(1234, "JPY") == "¥1,234"
    assert format_money(Decimal("1234.5"), "JPY") == "¥1,235"
    assert format_money(-0.4, "JPY") == "¥0" or format_money(-0.4, "JPY") == "-¥0"
    assert format_money(1000000, "JPY") == "¥1,000,000"


def test_parse_yen():
    value, code = parse_money("¥1,234")
    assert code == "JPY" and value == Decimal("1234")
    assert parse_money("-¥50") == (Decimal("-50"), "JPY")


def test_others_unchanged():
    assert format_money(Decimal("1234.5"), "USD") == "$1,234.50"
    assert format_money(2, "EUR") == "€2.00"
    assert parse_money("$0.10") == (Decimal("0.10"), "USD")
    assert str(parse_money("$3")[0]) == "3.00"
`,
    },
    referenceFix: [
      { path: 'money/currencies.py', old: '    "USD": {"symbol": "$"},\n    "EUR": {"symbol": "€"},\n    "GBP": {"symbol": "£"},', new: '    "USD": {"symbol": "$", "decimals": 2},\n    "EUR": {"symbol": "€", "decimals": 2},\n    "GBP": {"symbol": "£", "decimals": 2},\n    "JPY": {"symbol": "¥", "decimals": 0},' },
      {
        path: 'money/format.py',
        old: `    q = Decimal(str(amount)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    sign = "-" if q < 0 else ""
    return f"{sign}{info['symbol']}{abs(q):,.2f}"`,
        new: `    exp = Decimal(1).scaleb(-info["decimals"])
    q = Decimal(str(amount)).quantize(exp, rounding=ROUND_HALF_UP)
    sign = "-" if q < 0 else ""
    return f"{sign}{info['symbol']}{abs(q):,.{info['decimals']}f}"`,
      },
      { path: 'money/format.py', old: 'value = Decimal(number).quantize(Decimal("0.01"))', new: 'value = Decimal(number).quantize(Decimal(1).scaleb(-info["decimals"]))' },
    ],
  },
];

export function suiteTask(id: string): SuiteTask {
  const t = SUITE_TASKS.find((x) => x.id === id);
  if (!t) throw new Error(`unknown suite task "${id}". Known: ${SUITE_TASKS.map((x) => x.id).join(', ')}`);
  return t;
}

function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), c);
  }
}

/** Creates the task's repository (visible files only) as a fresh git repo in `dir`. */
export async function createSuiteTask(t: SuiteTask, dir: string, python: string): Promise<AgentTask> {
  mkdirSync(dir, { recursive: true });
  await git(dir, ['init', '--quiet']);
  writeFiles(dir, t.files);
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '--quiet', '-m', t.id]);
  const baseCommit = (await git(dir, ['rev-parse', 'HEAD'])).stdout.trim();
  return { id: t.id, repo: dir, baseCommit, problem: t.problem, testCommand: pytestCommand(python) };
}

/** Writes the hidden tests into a checkout (the agent's final worktree) before grading it. */
export function addHiddenTests(t: SuiteTask, checkout: string): void {
  writeFiles(checkout, t.hiddenTests);
}

/** Applies the reference fix to a checkout. Throws if an edit does not match exactly once. */
export function applyReferenceFix(t: SuiteTask, checkout: string): void {
  for (const e of t.referenceFix) {
    const p = path.join(checkout, e.path);
    const src = readFileSync(p, 'utf8');
    if (src.split(e.old).length !== 2) throw new Error(`${t.id}: reference edit does not match once in ${e.path}`);
    writeFileSync(p, src.replace(e.old, e.new));
  }
}
