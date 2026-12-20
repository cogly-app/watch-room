# سينما السلاحف — Watch Room

واحد يشغّل فيلم من جهازه أو يشارك شاشته، والتاني يتفرج معاه من المتصفح أو من التطبيق بكود ٤ حروف.
الصورة والصوت بيمشوا مباشرة بين الجهازين (WebRTC). مفيش سيرفر بيشوف الفيلم.

نفس الصفحات بتشتغل في كل مكان: متصفح الكمبيوتر، متصفح التليفون، تطبيق ويندوز، وتطبيق أندرويد.

---

## وضعين للتوصيل

| الوضع | إزاي الجهازين بيتقابلوا | امتى تستخدمه |
|---|---|---|
| **السيرفر المحلي** (الافتراضي) | `node server.js` على جهاز الهوست، والضيف بيفتح اللينك | نفس الواي فاي، أو مع نفق (cloudflared) |
| **البروكر** (`?broker=1`) | سيرفر إشارات عام (PeerJS cloud) — مفيش أي حاجة بتتشغّل عندك | التليفون، والتطبيقات، وأي جهازين على شبكتين مختلفتين |

البروكر بيوصّل الإشارات بس. الفيلم لسه مباشر بين الجهازين، والبروكر مش شايفه.
البروكر مش بيضمن اختراق كل شبكة: STUN بيكفي أغلب شبكات البيت، لكن شبكة شركة أو CGNAT محتاجة TURN
(انسخ `turn.example.json` لـ `turn.json` وحط بيانات Cloudflare Realtime TURN أو Metered).

## تشغيل محلي

```bash
npm install          # مرة واحدة (أدوات البناء والاختبارات)
node server.js       # أو: npm run web
```

افتح `http://localhost:8080` على كمبيوتر بـ Chrome أو Edge. مفيش أي مكتبة مطلوبة للتشغيل —
`server.js` بيستخدم Node وحده.

للتطبيق الديسكتوب: `npm start` (Electron).

## البناء

```bash
npm run build:win     # dist/OdetElFarga-win-x64.zip  (تطبيق ويندوز محمول)
npm run build:web     # dist/WatchRoom-web-win-x64.zip (نسخة المتصفح + node.exe جواها)
cd android && gradle assembleDebug   # android/app/build/outputs/apk/debug/app-debug.apk
```

تطبيق الأندرويد هو نفس الصفحات داخل WebView، بتتحمّل من
`https://appassets.androidplatform.net` (أوريجن آمن عادي، مش `file://`)، وفيه اختيار فيلم من ذاكرة التليفون.

## GitHub Actions

`.github/workflows/build.yml` بيشتغل على أي push (أو يدويًا من تبويب Actions) وبينتج
**artefact-ين** جاهزين للتنزيل:

- `OdetElFarga-windows-x64` — تطبيق ويندوز المحمول (zip)
- `watch-room-android-debug` — ملف APK موقّع بمفتاح debug (بيتركب على أي تليفون)

مفيش أي secrets مطلوبة. الـAPK بيتوقّع بمفتاح debug اللي Gradle بيعمله لوحده.

### تشغيل الصفحات على GitHub Pages (خطوة يدوية مرة واحدة)

Settings → Pages → Source: **GitHub Actions**، وبعدها ضيف الملف ده كـ `.github/workflows/pages.yml`:

```yaml
name: pages
on:
  push:
    branches: [main]
permissions:
  contents: read
  pages: write
  id-token: write
jobs:
  deploy:
    runs-on: ubuntu-latest
    environment:
      name: github-pages
    steps:
      - uses: actions/checkout@v4
      - uses: actions/configure-pages@v5
      - uses: actions/upload-pages-artifact@v3
        with:
          path: public
      - uses: actions/deploy-pages@v4
```

بعد كده الضيف بيفتح `https://<user>.github.io/<repo>/guest.html?broker=1&code=XXXX`،
والهوست بيفتح `.../host.html?broker=1` — ومش محتاج أي جهاز شغّال غير جهازه هو.

## الاختبارات

```bash
node test/signaling.test.mjs      # السيرفر: أكواد، سعة، توجيه الرسايل، الخروج
node test/browser.e2e.mjs         # متصفح حقيقي: هوست + ضيفين (محتاج puppeteer-core + Chrome)
node test/electron.e2e.cjs        # التطبيق نفسه على شاشة افتراضية: ملف بصوت + مشاركة شاشة
node test/mobile.e2e.cjs          # هوست وضيف بمقاسات تليفون ولمس: المسار العادي + canvas
node test/broker.e2e.cjs          # الاتصال عن طريق البروكر العام بدل السيرفر المحلي
node test/static.e2e.cjs          # استضافة ساكنة (زي Pages) + البروكر، من غير أي سيرفر
node test/apk-check.cjs           # كل لينك في الصفحات لازم يكون ملف موجود جوه الـAPK

cd android && gradle testDebugUnitTest   # يشغّل WebViewAssetLoader الحقيقي على أصول التطبيق
```

## اللي التليفون مش قادر عليه

- **تسجيل شاشته بالصوت**: مفيش API في أندرويد ولا iOS لصوت النظام. الهوست من التليفون = يختار فيلم من ذاكرته.
- **تشغيل سيرفر محلي**: مستحيل، وعلشان كده فيه وضع البروكر.
- **تغيير مستوى صوت الفيديو على iOS**: أزرار الجهاز بس (الصفحة بتخفي الشريط وتقول كده).
- **التاب في الخلفية**: كروم بيأجّل تحميل الميديا في التابات المخفية، وعلى التليفون أي تطبيق تاني بيوقف البث.

## الملفات

```
server.js              سيرفر الإشارات + الصفحات (صفر مكتبات)
public/index.html      صفحة الدخول
public/host.html|js    الهوست: يفتح أوضة، يشارك شاشة أو ملف، يشوف كل ضيف ورفعه
public/guest.html|js   الضيف: كود، فيديو، وضع سينما على التليفون
public/transport.js    النقل المباشر (mesh) — السيرفر المحلي
public/broker.js       النقل عن طريق البروكر العام
public/rtc.js          STUN/TURN، نداءات السيرفر، تفضيل H.264
public/vendor/         peerjs (البروكر)
electron/main.js       غلاف ويندوز: يشغّل السيرفر، قائمة الشاشات، منع النوم
android/               غلاف أندرويد (WebView + اختيار ملف)
build/make-win.cjs     بناء تطبيق ويندوز (بيشتغل على لينكس وماك وويندوز)
build/make-web.cjs     بناء نسخة المتصفح (بينزّل node.exe جوه الفولدر)
test/                  الاختبارات الخمسة
```

## بناء الـ APK
صفحات الويب بتتنسخ جوه الأبلكيشن بأمر واحد قبل البناء:

```
node build/sync-www.cjs
cd android && gradle testDebugUnitTest assembleDebug
```

مجلد `android/app/src/main/assets/www` ناتج من `public/` ومش بيتعدل بالإيد. الـ GitHub Action بينفذ نفس الخطوة لوحده.
