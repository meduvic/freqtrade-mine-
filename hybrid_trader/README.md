# نبض — Hybrid Trader Dry Run MVP

نموذج أولي عربي متجاوب لواجهة تداول آلي مبنية حول Freqtrade. الهدف منه عرض الفكرة والتجربة في **Dry Run**، وليس نشر روبوت تداول حقيقي أو تقديم نصيحة استثمارية.

## ما الموجود حاليًا؟

- واجهة ويب عربية RTL متجاوبة مع الموبايل.
- محاكاة محلية لثلاثة أزواج: BTC/USDT وETH/USDT وSOL/USDT.
- رسم بياني، ملخص محفظة افتراضية، عمليات وإشارات.
- أزرار إيقاف/تشغيل وإعادة المحاكاة في الوضع المحلي فقط.
- استراتيجية `HybridStrategy` قابلة للنقل إلى Freqtrade.
- ملف إعداد Dry Run ل Binance Spot.
- قارئ اختياري لواجهة Freqtrade REST API عبر خادم Node، بدون إرسال مفاتيح API إلى المتصفح.
- Adapter جديد لربط TradingAgents بإشارات مدرجة ومؤرخة ضمن عقد `nabd-signals/v1`، مع استراتيجية `TradingAgentsHybridStrategy` للـBacktest/Dry Run.

> **مهم:** درجة "Hybrid" في المحاكاة المحلية هي مؤشر توضيحي شفاف، وليست نموذج AI مدربًا. طبقة TradingAgents هي أبحاث AI فقط وليست نموذج ML مدربًا أو ضامنًا للربح. تدريب نموذج ML والتحقق منه خارج العينة يأتي في مرحلة لاحقة. لا توجد أوامر حقيقية في الوضع المحلي.

## تشغيل الواجهة المحلية

يتطلب Node.js 22 أو أحدث (مطابقًا لمتطلب TradingAgents)، ولا يحتاج تثبيت حزم npm:

```bash
cd hybrid_trader
npm start
```

أو مباشرة:

```bash
node hybrid_trader/server.mjs
```

المولد يستمع افتراضيًا على `0.0.0.0:3000` حتى تعمل المعاينة داخل بيئة Arena. يمكن تغيير المنفذ مع `PORT`.

## اختبار المحاكاة وAdapter

```bash
cd hybrid_trader
npm test
```

`npm test` يشغّل اختبارات Node وPython معًا. يمكن تشغيل `npm run test:node` أو `npm run test:python` منفصلين. اختبارات بيانات Binance تستخدم صفوف اصطناعية فقط؛ لا تنزل بيانات سوق حقيقية ولا تشغّل TradingAgents أو Freqtrade.

## تشغيل استراتيجية Freqtrade الحقيقية في Dry Run

Freqtrade نفسه يحتاج Python 3.12 أو أحدث، ويُوصى باستخدام Docker. لا تشغل هذا الفرع التطويري كتداول حقيقي دون مراجعة.

```bash
mkdir -p user_data/strategies
cp hybrid_trader/strategy/HybridStrategy.py user_data/strategies/
cp hybrid_trader/config/freqtrade_dry_run.example.json user_data/config.json
```

ثم عدل `user_data/config.json` محليًا فقط:

- أبقِ `"dry_run": true`.
- أدخل بيانات Binance إذا كان اتصال المنصة مطلوبًا للبيانات أو المحاكاة.
- فعّل `api_server` فقط إذا كنت ستصل إليه من لوحة نبض، مع كلمة مرور قوية ومحاضر JWT عشوائية.
- الملف المثال يستخدم `initial_state: running` مع `dry_run: true`؛ إذا أبقيته `stopped` فابدأ الروبوت من FreqUI بعد المراجعة.

### السكربت الموحد: Download → Backtest → Dry Run

من جذر الريبو، بعد نسخ الاستراتيجية وملف الإعداد كما أعلاه:

```bash
# جلب بيانات Binance التاريخية فقط
./hybrid_trader/scripts/run_hybrid.sh download

# Backtest على البيانات المحفوظة
./hybrid_trader/scripts/run_hybrid.sh backtest

# المراحل كاملة، مع تأكيد قبل Dry Run
./hybrid_trader/scripts/run_hybrid.sh all

# أو في بيئة غير تفاعلية بعد مراجعة الإعدادات
./hybrid_trader/scripts/run_hybrid.sh all --yes
```

السكربت يفشل قبل Backtest أو Dry Run إذا كان `dry_run` غير `true`، ويضيف دائمًا `--dry-run` إلى أمر `trade`. في Docker يستخدم override مؤقت وقاعدة SQLite منفصلة، ولا يغير `docker-compose.yml` أو ملف الإعداد. يمكن اختيار Runtime عبر `FREQTRADE_RUNTIME=docker` أو `native`.

> السكربت يتطلب ملف JSON صالحًا بدون تعليقات. لا يطبق التداول الحي، ولا يغير `dry_run` إلى `false`، ولا يطبـع مفاتيح API أو ينقلها إلى الواجهة.

مثال التشغيل المباشر من جذر الريبو بعد تثبيت متطلبات Freqtrade:

```bash
freqtrade trade \
  --config user_data/config.json \
  --strategy HybridStrategy \
  --dry-run
```

لا ترفع `user_data/config.json` أو أي ملف يحتوي على `api_key` أو `secret` أو كلمات مرور إلى Git.

## ربط TradingAgents كطبقة أبحاث (Backtest / Dry Run فقط)

### المعمارية وحدود الأمان

```text
Binance OHLCV عبر Freqtrade
  -> ملف محلي JSON / JSON.gz / CSV
  -> tradingagents/adapter.mjs --run
  -> TradingAgents headless (أبحاث فقط، بدون أوامر تداول)
  -> user_data/tradingagents_signals.json (عقد nabd-signals/v1)
  -> TradingAgentsHybridStrategy
  -> Freqtrade Backtest أو Dry Run
  -> واجهة نبض للقراءة فقط
```

- **Binance وFreqtrade هما مصدر بيانات السوق ومسار الأوامر.** Adapter و`binance_data.mjs` لا ينزلان بيانات ولا يتصلان بالبورصة ولا يحتفظان بمفاتيحها. قد يتصل TradingAgents بمزوّد النموذج الذي تختاره محليًا، لكن لا يمرر مفاتيح Binance إليه.
- `--run` **يلزم** `--binance-data` محليًا. يقرأ Adapter صفوف OHLCV، يرفض بيانات المستقبل، ويستبعد الشمعة الحالية غير المكتملة. الافتراضي إرسال آخر 200 شمعة مغلقة (حد الإخراج 5000)؛ حد إدخال الملف 100,000 شمعة وحجم 8 MiB، لذا لا يُرفض ملف تنزيل 90 يومًا على `5m` لأن عدد صفوفه أكبر من حد الإخراج.
- TradingAgents الافتراضي قد يستخدم Yahoo/Tauric في أدوات مثل `price_history` و`quote`. يقبل Adapter أدوات الحساب/التحكم فقط، ويرفض الجلسة إذا احتوت على أدوات بيانات خارجية أو غير معروفة حتى لو كان الجواب النهائي JSON صالحًا.
- يطلق Adapter عملية TradingAgents ببيئة مصفاة: لا تُنقل مفاتيح Binance أو Freqtrade أو `NABD_*` إلى الابن. يمكن تمرير مفاتيح مزوّد النموذج صراحة عبر متغيرات `TRADINGAGENTS_*` أو `OPENAI_API_KEY` ونحوها، مع بقائها خارج Git.
- لا يُحوّل نص حر مثل «buy BTC» إلى أمر. المطلوب كائن صريح `type: nabd_signal` يحتوي `pair` و`as_of` و`side` و`confidence` و`sources`؛ والـschema الكامل في `hybrid_trader/tradingagents/signal.schema.json`.
- **لا تثبت provenance بالكامل من جواب نهائي فقط.** استخدم مسار `--run` مع ملف Binance المحلي وJSONL كاملًا. النموذج قد يحاكي حتى مع التحقق الشكلي؛ مراجعة الإنسان وBacktest التاريخي لازمان.
- الاستراتيجية ترفض كل أوضاع التشغيل باستثناء Backtest وDry Run، وترفض Live وFutures صراحةً؛ والسكربت يفرض `--dry-run`. لا يوجد أي مسار live orders في هذا التكامل.

### 1) تجهيز ملفات محلية دون لمس إعدادك الحالي

Freqtrade يحتاج Python >=3.12 (أو Docker). انسخ الملفات الثلاثة إلى مجلد الاستراتيجية نفسه لأن المستورد المحلي يعتمد على ذلك:

```bash
mkdir -p user_data/strategies
cp hybrid_trader/strategy/HybridStrategy.py user_data/strategies/
cp hybrid_trader/strategy/TradingAgentsHybridStrategy.py user_data/strategies/
cp hybrid_trader/tradingagents/signal_store.py user_data/strategies/
```

أنشئ نسخة إعداد محلية منفصلة بدل استبدال `user_data/config.json`:

```bash
cp hybrid_trader/config/freqtrade_dry_run.example.json user_data/config.tradingagents.local.json
```

راجع النسخة محليًا: ابقِ `dry_run: true`، واملأ بيانات Binance/API فقط إذا كانت مطلوبة. ملف المثال يضبط `dataformat_ohlcv: json` ليتوافق مع Adapter. لا ترفع النسخة أو أي مفاتيح إلى Git.

### 2) جلب بيانات Binance الحقيقية

من جذر الريبو، بعد مراجعة الإعداد المحلي:

```bash
FREQTRADE_CONFIG=user_data/config.tradingagents.local.json \
  ./hybrid_trader/scripts/run_hybrid.sh download
```

السكربت يمرر الإعداد إلى `download-data` بحيث يتطابق `datadir` و`dataformat` مع Backtest. إذا كان الإعداد existing يستخدم `feather`، حوّل نسخة بيانات إلى JSON/CSV باستخدام أدوات Freqtrade المحلية أو مرر ملف CSV؛ لا تفترض أن Adapter يقرأ Feather. غالبًا يكون الملف مثل:

```text
user_data/data/binance/BTC_USDT-5m.json
```

يقبل Adapter صيغة Freqtrade positional JSON (`[[timestamp_ms, open, high, low, close, volume], ...]`) أيضًا، مع `--pair` و`--timeframe`.

### 3) توليد إشارة مدرجة

ثبّت TradingAgents محليًا (Node >=22) واعدّ نموذجك ومفاتيحه خارج الريبو. ثم:

```bash
node hybrid_trader/tradingagents/adapter.mjs --run \
  --pair BTC/USDT --timeframe 5m \
  --binance-data user_data/data/binance/BTC_USDT-5m.json \
  --output user_data/tradingagents_signals.json
```

لاختبار تاريخي محدد الوقت، أضف `--now ISO_TIMESTAMP` و`--historical` فقط عند إعادة تشغيل إشارات قديمة. في هذا النمط يزيل `--historical` حد العمر الحالي ويستبعد الشموع بعد وقت التقييم من ملف البيانات لمنع look-ahead؛ ولا يسمح بإشارة `as_of` مستقبلية. يمكن استخدام `--input output.jsonl` لمعالجة مخرجات TradingAgents المحفوظة بدل `--run`.

متغيرات اختيارية:

- `TRADINGAGENTS_BIN`: مسار executable، الافتراضي `tradingagents`.
- `TRADINGAGENTS_ARGS`: مصفوفة JSON من arguments إضافية، مثل `["--model","openai/gpt-4o"]`.
- `--max-candles`: عدد الشموع المغلقة المرسلة (الافتراضي 200).

مثال على شكل الملف الناتج (بيانات توضيحية وليست إشارة سوق حقيقية):

```json
{
  "schema": "nabd-signals/v1",
  "signals": [{
    "signal_id": "ta-example",
    "type": "nabd_signal",
    "pair": "BTC/USDT",
    "as_of": "2026-12-25T10:00:00.000Z",
    "side": "hold",
    "confidence": 0,
    "source": "tradingagents",
    "validation": "nabd-v1",
    "rationale": "example only",
    "sources": ["binance_ohlcv"]
  }]
}
```

### 4) Backtest ثم Dry Run

يجب أن يحتوي ملف الإشارات على إشارات **تاريخية مؤرخة** لكل نقطة تقييم مطلوب اختبارها؛ إشارة حالية واحدة لا تشكل Backtest ولا تثبت ربحية. شغل Backtest عبر السكربت مع الاستراتيجية الجديدة:

```bash
FREQTRADE_CONFIG=user_data/config.tradingagents.local.json \
FREQTRADE_STRATEGY=TradingAgentsHybridStrategy \
FREQTRADE_STRATEGY_FILE=user_data/strategies/TradingAgentsHybridStrategy.py \
  ./hybrid_trader/scripts/run_hybrid.sh backtest
```

بعد مراجعة نتائج Backtest، ابدأ Dry Run مع تأكيد تفاعلي:

```bash
FREQTRADE_CONFIG=user_data/config.tradingagents.local.json \
FREQTRADE_STRATEGY=TradingAgentsHybridStrategy \
FREQTRADE_STRATEGY_FILE=user_data/strategies/TradingAgentsHybridStrategy.py \
  ./hybrid_trader/scripts/run_hybrid.sh dry-run
```

أو الأمر المباشر مع العلم الصريح:

```bash
freqtrade trade --config user_data/config.tradingagents.local.json \
  --strategy TradingAgentsHybridStrategy --dry-run
```

في Docker استخدم المسار داخل الحاوية لمتغير `NABD_SIGNAL_FILE` (عادة `/freqtrade/user_data/tradingagents_signals.json`)، وليس مسار المضيف. يجب أن يكون ملف الإشارات متاحًا للـNode server أيضًا إذا أردت عرضه في لوحة نبض.

### سلوك الاستراتيجية والمخاطر

- الدخول يحتاج `enter_long` الفني الأصلي **وإشارة AI buy** بثقة >= `NABD_MIN_CONFIDENCE` (الافتراضي 0.65).
- إشارة AI sell لا تنشئ أمرًا منفردًا؛ تحتاج تأكيد MACD/EMA هبوطيًا. exits الفنية وstop-loss remain نشطة.
- ملف الإشارات غائب أو غير صالح يوقف البدء أو يمنع الدخول الجديد؛ لا يوجد fallback إلى نص النموذج.
- كل إشارة تُطبق مرة واحدة فقط في أول شمعة مؤهلة، ولا تُستخدم قبل `as_of` أو بعد نافذة timeframe. الافتراضي `max_open_trades = 3` مع stop-loss الموروث، وراجع الإعداد قبل التشغيل.
- متغيرات التشغيل: `NABD_SIGNAL_FILE`، `NABD_SIGNAL_MAX_AGE_MINUTES` (30 افتراضيًا)، و`NABD_MIN_CONFIDENCE` (0.65 افتراضيًا).

## ربط لوحة نبض بـ Freqtrade (للقراءة فقط)

عند تعيين `FREQTRADE_API_URL` يقوم الخادم بقراءة البيانات من Freqtrade بالنيابة عن الواجهة. المتصفح يتصل دائمًا بـ `/api/dashboard` النسبي، ولا يتصل مباشرة بخدمة Freqtrade.

```bash
export FREQTRADE_API_URL="http://127.0.0.1:8080/api/v1"
export FREQTRADE_USERNAME="user_from_local_config"
export FREQTRADE_PASSWORD="password_from_local_config"
npm start
```

هذه المتغيرات خاصة بالخادم فقط. لا تضعها في JavaScript أو في الكود العام. الواجهة الحالية لا تسمح بالتحكم في Freqtrade من المتصفح؛ استخدم واجهة Freqtrade الآمنة أو VPN/SSH tunnel حسب توثيق المشروع.

عند تعيين `NABD_SIGNAL_FILE` (أو استخدام المسار الافتراضي `user_data/tradingagents_signals.json`)، يقرأ خادم Node ملف الإشارات المدرج ويعرضها مع الثقة والوقت، بعد التحقق من schema. المتصفح لا يقرأ الملف مباشرة. إذا فشل اتصال Freqtrade لا تُعرض بيانات محاكاة أو أرباح افتراضية بديلة؛ تظهر حالة غير متاح.

## حدود النموذج والأمان

- المحاكاة المحلية لا تتصل فعلًا بـ Binance ولا تنفذ أوامر.
- لا تفعّل التداول الحقيقي إلا بعد Backtesting وDry Run ومراجعة المخاطر.
- استخدم مفاتيح API بصلاحيات تداول فقط، دون سحب الأموال، إن كان ذلك مدعومًا من المنصة.
- لا تكشف API أو كلمات المرور في الواجهة أو السجلات أو Git.
- لا تعرض Freqtrade API مباشرة للإنترنت؛ توثيقه يحذر من ذلك.
- الاستراتيجيات الحالية للاختبار التعليمي ولا تضمن ربحًا؛ نتائج Dry Run المحاكاة ليست أرباحًا حقيقية.
- TradingAgents غير موصول مباشرة بالبورصة، وأي إشارة يجب مراجعتها والتحقق من مصدر بياناتها قبل استخدامها.

## الخطوات التالية المقترحة

1. تدريب نموذج ML على بيانات تاريخية مع منع تسرب البيانات المستقبلية.
2. إضافة اختبارات Backtesting وتحليل Look-ahead/Recursive bias.
3. إضافة مصادقة مستخدمين وصلاحيات إلى الواجهة.
4. تحويل الواجهة إلى PWA أو تطبيق أصلي إذا لزم.
5. إضافة حدود خسارة يومية و killing switch مستقل عن الواجهة.
