/* =====================================================================
 * default.js - generic shelf-tag extractor, any retailer
 * ---------------------------------------------------------------------
 * 2026-12-22 - built from rewe.js for the "Default shelf" route: every
 * banner that has no route of its own. Same code, same output columns,
 * same model settings as the retailer scripts. Only the parts that
 * describe ONE retailer's tag are gone; in their place the prompt says
 * what shelf tags in general print, and has the model identify each
 * number by its ROLE instead of by where one chain prints it.
 *
 * WHAT IS SHARED WITH rewe.js, lidl.js, aldi-sud.js AND aldi-nord.js
 *   - the output columns, exactly as before (see baseRow)
 *   - every normalization helper: parsePrice, normalizeSku, normalizeUpc,
 *     labelledPlu, checkUnitPrice, resolveCurrency, checkBind,
 *     tagIndexBase, resolveSku
 *   - RAW_DATA_JSON, including "tag_location" and the "packaging" block
 *   - the reading order (below), the tagLocation dedup, the printed-token
 *     and second-reading checks on the article number, ONE image per run
 *   - from rewe.js: an article number read cleanly but of an unexpected
 *     length goes to RAW_DATA_JSON "article_number_nonstandard", and a
 *     barcode number starting with "2" is marked "upc_scope": "store"
 *   A fix to the shared logic belongs in all five files.
 *
 * WHAT IS DIFFERENT
 *   - COUNTRY AND CURRENCY are read off each tag ("country", "currency"),
 *     as lidl.js did before it went Germany-only. CONFIG.DEFAULT_COUNTRY
 *     is '' here, so without a Country agent input the tag decides; with
 *     one, the input wins and is passed to the model as a hint.
 *   - "$" and "kr" name several countries, so they resolve through the
 *     country (AMBIGUOUS_CURRENCY), never on their own.
 *   - NO TAG LAYOUT. The prompt lists the pieces a tag prints (name,
 *     size, price, unit price, article number, barcode number, codes,
 *     badges) and how to tell them apart - not where any chain puts them.
 *   - ARTICLE NUMBER 4-8 digits (SKU_MIN/MAX_DIGITS), the range lidl.js
 *     and the ALDI scripts use. A clean 9-10 digit reading is kept in
 *     RAW_DATA_JSON for review, not shipped as SKU.
 *   - LOYALTY: any price the tag gates behind a card, an app, a
 *     membership or a coupon.
 *   - FIXTURES: no direction is assumed. The bind rests on a printed
 *     detail matching, as it already does in every other script.
 *   - extras "retailer": the store name, only when the tag prints it.
 *
 * WHAT A GENERIC PROMPT GIVES UP
 *   A retailer script knows where the article number sits and which
 *   badges are not discounts (REWE's TIEFPREIS, Lidl's BIO bubble). This
 *   one has to work that out from the tag, so on the same photo it is
 *   likely to return fewer SKUs and more "Check" rows. A banner that
 *   matters enough gets its own script, the way REWE did.
 *
 * TWO JOBS IN ONE CALL
 *   SECTION A reads the TAGS and nothing else.
 *   SECTION B reads the printed PANELS on the packages and returns no
 *   price. SECTION C binds one to the other. The result lands INSIDE
 *   RAW_DATA_JSON under "packaging", never in a column of its own, and
 *   only when the model says "high" AND checkBind() agrees.
 *   CONFIG.PACKAGING_ENABLED = false removes B and C from the prompt,
 *   the schema and the row.
 *
 * READING ORDER IS THE SAFEGUARD
 *   The tag object is emitted in the order the work is actually done:
 *
 *     tagLocation -> the large print -> rawPriceStrings -> confidence
 *       -> productIdPrinted -> productId
 *
 *   Naming the tag's place on the fixture first commits the model to ONE
 *   physical tag before it reads a character, and gives the dedup key.
 *   Grading legibility BEFORE the article number means the grade can no
 *   longer be a rationalisation of a number already written.
 *   productIdPrinted is the whole token read character by character;
 *   productId must be derivable from it or the code drops both.
 *
 * ONE IMAGE PER RUN
 *   The agent sends a single photo, so there is no image selection, no
 *   "IMAGE 1" numbering and no imageIndex on a row. If the imageURL input ever
 *   carries a pipe-separated list, the first link is read and the rest
 *   are ignored with a warning.
 * ===================================================================== */

(async function () {
  try {
    // Mozenda treats any pair of percent signs in the script as an agent
    // input and substitutes it before the script runs. The only literal
    // percent signs in this file are the two real inputs (imageURL and
    // Country, near the bottom); everywhere else the character is built at
    // run time.
    const PCT = String.fromCharCode(37);

    const CONFIG = {
      // Same model and settings as aldi-sud.js since 2026-09-30. No
      // thinkingConfig is sent, so the model uses its own default.
      MODEL: 'gemini-3.8-flash',
      // 0: always the most likely reading, so the same tag reads the same
      // way on every photo.
      TEMPERATURE: 0,
      MAX_OUTPUT_TOKENS: 32768,

      // Keeps more image detail for the small article-number print. Costs
      // more input tokens. '' = Gemini's default. If Gemini rejects it (an
      // error mentioning mediaResolution), set this back to ''.
      MEDIA_RESOLUTION: 'MEDIA_RESOLUTION_HIGH',

      // gemini-3.8-flash, USD per 1M tokens (output includes thinking).
      // Google doubles every rate on 2027-01-01; readUsage takes the last
      // entry whose date has been reached, so no edit is needed then.
      PRICES: [
        { from: '2026-01-01', input: 0.75, cachedInput: 0.075, output: 3.75 },
        { from: '2027-01-01', input: 1.50, cachedInput: 0.15, output: 7.50 }
      ],

      // Any market: the model reads "country" and "currency" off each tag.
      // '' means no pin, so the tag decides. A Country agent input pins
      // the market and, with COUNTRY_OVERRIDES_MODEL, wins over the tag.
      DEFAULT_COUNTRY: '',
      COUNTRY_OVERRIDES_MODEL: true,

      // A retailer article number is short: Lidl prints 7, ALDI 6, REWE 7.
      // 4-8 is the range lidl.js and the ALDI scripts use. The prompt keeps
      // the short codes printed beside it ("0004", "057") out of
      // productIdPrinted; normalizeSku drops a token with two candidates.
      SKU_MIN_DIGITS: 4,
      SKU_MAX_DIGITS: 8,

      // An article number the model read clearly (no "?", both readings
      // agree) but whose length is outside SKU_MIN/MAX_DIGITS. It never
      // ships as SKU - it goes to RAW_DATA_JSON "article_number_nonstandard"
      // so a new tag format shows up in review instead of vanishing. With
      // SKU 4-8, that means 9 or 10 digits here.
      // Lengths outside this range are not recorded. false = off.
      SKU_NONSTANDARD_TO_RAW: true,
      SKU_NONSTANDARD_MIN_DIGITS: 5,
      SKU_NONSTANDARD_MAX_DIGITS: 10,

      // true drops any productId the model did not back with a printed
      // token. It is OFF because a single omission by the model then empties
      // the whole SKU column, which is exactly what happened the first time
      // it was switched on - a high price for catching the model abstaining
      // in one field but not the other.
      //
      // The check that carries the real weight runs either way: when BOTH
      // fields come back, a productId that is not inside its own printed
      // token is a contradiction and is dropped.
      //
      // Neither setting catches a confident misread. If the model
      // transcribes "483224|4|F1" off a tag that reads "683224|4|F1", the
      // two fields agree and the row ships. Nothing in the response can
      // reveal that - only the photo can. (That token is ALDI's; a Lidl one
      // reads "36/0080987", a REWE one "2432136".)
      SKU_REQUIRE_PRINTED_TOKEN: false,

      // Unit-price check tolerance: the larger of the two.
      UNIT_PRICE_TOLERANCE_ABS: 0.02,
      UNIT_PRICE_TOLERANCE_PCT: 0.02,

      // What the "clean" column says when price / size does not reproduce
      // the printed unit price. '' = keep "Clean" and only log it.
      UNIT_PRICE_MISMATCH_FLAG: 'Check',

      // The same, when the unit price cannot be verified at all (no size,
      // units that do not compare). '' = keep "Clean" and only log it.
      UNIT_PRICE_AMBIGUOUS_FLAG: 'Check',

      // costco.js skips any label without BOTH a price and a product ID.
      // Measured on the real ALDI export that would drop 34 percent of rows, so
      // it is off: a priced row with no article number is still the
      // price we came for. Turn it on only if downstream needs an ID.
      REQUIRE_ID_WITH_PRICE: false,

      // A failed call means we learned nothing, not that the shelf was
      // empty. true hands the item back to Mozenda as failed; false
      // writes one row marked 'Error' instead.
      STOP_ON_EXTRACTION_ERROR: true,

      RAW_MAX_EXTRAS: 20,
      RAW_MAX_VALUE_CHARS: 200,

      // Literal price transcription: enough for a busy promo tag and no
      // more. It exists so a reviewer can spot a misread.
      RAW_MAX_PRICE_STRINGS: 8,
      RAW_MAX_PRICE_STRING_CHARS: 40,

      // ---- Packaging pass -------------------------------------------
      PACKAGING_ENABLED: true,

      // Strict. false also accepts "medium"; nothing ever accepts "low".
      PACKAGING_REQUIRE_HIGH_CONFIDENCE: true,

      PACKAGING_MAX_INGREDIENT_CHARS: 10000,
      PACKAGING_MAX_PARSED_ITEMS: 80,
      PACKAGING_MAX_NUTRIENTS: 30,
      PACKAGING_MAX_CLAIMS: 15,
      PACKAGING_MAX_SCORES: 5,
      PACKAGING_MAX_LIST_ITEM_CHARS: 200,

      // Net content on the pack vs ITEM_SIZE on the tag: past this gap
      // they are not the same product and the bind is refused.
      BIND_SIZE_TOLERANCE_PCT: 0.02
    };

    // lidl.js's markets, plus the other markets a default route can see.
    // Fills CURRENCY when the tag prints no symbol, and resolves the
    // symbols that name several countries (AMBIGUOUS_CURRENCY).
    const COUNTRY_CURRENCY = {
      DE: 'EUR', AT: 'EUR', BE: 'EUR', NL: 'EUR', LU: 'EUR', FR: 'EUR',
      IE: 'EUR', ES: 'EUR', PT: 'EUR', IT: 'EUR', MT: 'EUR', CY: 'EUR',
      GR: 'EUR', SK: 'EUR', SI: 'EUR', HR: 'EUR', LT: 'EUR', LV: 'EUR',
      EE: 'EUR', FI: 'EUR', BG: 'EUR',
      CH: 'CHF', GB: 'GBP', PL: 'PLN', CZ: 'CZK', HU: 'HUF', RO: 'RON',
      RS: 'RSD', DK: 'DKK', SE: 'SEK', NO: 'NOK', IS: 'ISK',
      US: 'USD', CA: 'CAD', MX: 'MXN', AU: 'AUD', NZ: 'NZD'
    };

    // Printed symbol -> ISO-4217. "kr", "$" and "¢" are left out on
    // purpose: each names several countries, so it is resolved by the
    // country (AMBIGUOUS_CURRENCY, see resolveCurrency). A prefixed dollar
    // ("CA$", "A$") names one.
    const CURRENCY_SYMBOLS = {
      '€': 'EUR', eur: 'EUR', euro: 'EUR',
      '£': 'GBP', gbp: 'GBP', p: 'GBP',
      chf: 'CHF', fr: 'CHF', 'fr.': 'CHF', sfr: 'CHF',
      'zł': 'PLN', zl: 'PLN', pln: 'PLN',
      'kč': 'CZK', kc: 'CZK', czk: 'CZK',
      ft: 'HUF', huf: 'HUF',
      lei: 'RON', ron: 'RON',
      din: 'RSD', rsd: 'RSD',
      'лв': 'BGN', 'лв.': 'BGN', bgn: 'BGN',
      dkk: 'DKK', sek: 'SEK',
      usd: 'USD', 'us$': 'USD',
      'ca$': 'CAD', 'c$': 'CAD', 'a$': 'AUD', 'au$': 'AUD', 'nz$': 'NZD', 'mx$': 'MXN'
    };
    const AMBIGUOUS_CURRENCY = {
      kr: ['DK', 'SE', 'NO', 'IS'], 'kr.': ['DK', 'SE', 'NO', 'IS'],
      '$': ['US', 'CA', 'MX', 'AU', 'NZ'], '¢': ['US', 'CA']
    };

    // House style from costco.js: lowercase metric, title-case count
    // codes. Keys are lowercase with spaces and dots removed.
    const UOM_MAP = {
      mg: 'mg', g: 'g', gr: 'g', gram: 'g', grams: 'g', gramm: 'g', grammes: 'g', grammi: 'g',
      kg: 'kg', kilo: 'kg', kilogram: 'kg', kilogramm: 'kg', kilogramme: 'kg',
      ml: 'ml', cl: 'cl', dl: 'dl',
      l: 'l', lt: 'l', ltr: 'l', liter: 'l', litre: 'l', litro: 'l', litri: 'l',
      oz: 'oz', floz: 'fl oz', lb: 'lb', lbs: 'lb',
      qt: 'qt', quart: 'qt', pt: 'pt', pint: 'pt', gal: 'gal', gallon: 'gal',
      st: 'Ea', stk: 'Ea', 'stück': 'Ea', stueck: 'Ea', each: 'Ea', ea: 'Ea',
      pc: 'Ea', pcs: 'Ea', piece: 'Ea', pieces: 'Ea', stuks: 'Ea', stuk: 'Ea',
      szt: 'Ea', db: 'Ea', kos: 'Ea', pz: 'Ea', pezzi: 'Ea', 'unité': 'Ea', unites: 'Ea',
      unidad: 'Ea', unidades: 'Ea', un: 'Ea', ud: 'Ea', uds: 'Ea',
      pk: 'Pk', pack: 'Pk', packung: 'Pk', pckg: 'Pk',
      ct: 'Ct', count: 'Ct'
    };

    // Grams / millilitres / pieces per unit, for the unit-price check.
    const UOM_FACTOR = {
      mg: ['mass', 0.001], g: ['mass', 1], kg: ['mass', 1000],
      oz: ['mass', 28.349523], lb: ['mass', 453.59237],
      ml: ['volume', 1], cl: ['volume', 10], dl: ['volume', 100], l: ['volume', 1000],
      'fl oz': ['volume', 29.573530],
      pt: ['volume', 473.176473], qt: ['volume', 946.352946], gal: ['volume', 3785.411784],
      Ea: ['count', 1], Ct: ['count', 1]
    };

    // Ounces by weight and by volume, compared 1:1 by the unit-price
    // check only (see checkUnitPrice).
    const OUNCES = new Set(['oz', 'fl oz']);

    // Units where a 3-digit decimal part is normal and a thousands
    // separator is not ("1,395 kg"). See parseQuantity.
    const LARGE_UNITS = new Set(['kg', 'l', 'lb']);

    // -----------------------------------------------------------------
    // Input helpers
    // -----------------------------------------------------------------

    // A Mozenda placeholder the agent never filled arrives as the literal
    // input name wrapped in percent signs, which must not be mistaken for
    // real data.
    const UNFILLED_INPUT = new RegExp('^' + PCT + '[A-Za-z0-9_]*' + PCT + '$');
    function readAgentInput(raw) {
      const text = String(raw === null || raw === undefined ? '' : raw).trim();
      return UNFILLED_INPUT.test(text) ? '' : text;
    }

    function convertGoogleDriveUrl(url) {
      if (url.includes('drive.google.com')) {
        let fileId = null;

        const match1 = url.match(/\/d\/([a-zA-Z0-9_-]+)/);
        if (match1) fileId = match1[1];

        const match2 = url.match(/[?&]id=([a-zA-Z0-9_-]+)/);
        if (match2) fileId = match2[1];

        if (fileId) {
          return [
            `https://drive.google.com/thumbnail?id=${fileId}&sz=w2000`,
            `https://lh3.googleusercontent.com/d/${fileId}`,
            `https://drive.google.com/uc?export=view&id=${fileId}`
          ];
        }
      }

      return [url];
    }

    function blobToBase64(blob) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      });
    }

    // Google Drive links are tried in several forms (see
    // convertGoogleDriveUrl); any other URL is a single-entry list.
    async function fetchImageWithRetry(urlVariants) {
      for (let variantIndex = 0; variantIndex < urlVariants.length; variantIndex++) {
        const url = urlVariants[variantIndex];
        try {
          const imageResponse = await fetch(url);

          if (imageResponse.ok) {
            const imageBlob = await imageResponse.blob();
            const base64Image = await blobToBase64(imageBlob);
            const base64Data = base64Image.split(',')[1] || base64Image;

            return {
              inline_data: {
                mime_type: imageBlob.type || 'image/jpeg',
                data: base64Data
              }
            };
          }
        } catch (error) {
          // Continue to next variant
        }
      }

      console.error('Failed to fetch the image - every URL form was refused');
      return null;
    }

    // -----------------------------------------------------------------
    // Prompt - costco.js register: numbered, imperative, one rule a line.
    //
    //   buildTagSection()       the tag. Reads NOTHING off the packaging
    //   buildPackagingSection() the panels. Reads NOTHING off the tag
    //   buildBindingSection()   the only place the two meet, and only to
    //                           answer "which tag is this pack priced by?"
    // -----------------------------------------------------------------

    function buildTagSection() {
      const idRule = CONFIG.REQUIRE_ID_WITH_PRICE
        ? '\n5. A tag whose article number will not resolve is SKIPPED entirely'
        : '';

      return `
HOW TO WORK - once, in this order:
1. LOCATE - scan the photo top shelf to bottom, left to right, and give every tag a location: "shelf 2 from top, tag 3 from left". That location is the tag's identity
2. READ - take each tag in turn and read ONLY what is printed inside that tag's own border, plus a header card clipped directly to it
3. GRADE - say how well you could read it, BEFORE you report the small print
4. MOVE ON - carry nothing forward to the next tag

FOUR RULES
1. ONE PHYSICAL TAG = ONE ROW. Every tag with a readable price gets exactly one row, and no two rows share a location
2. A tag with NO readable price is skipped
3. NEVER take a value from a neighbouring tag, from the packaging behind the tag, or from what you already know about the product or the store
4. null IS A CORRECT ANSWER. A row with gaps is right; a row completed by guessing is wrong${idRule}

THE STORE IS NOT KNOWN IN ADVANCE
This photo can come from any supermarket, discounter or store, in any country. Nothing below describes one chain's layout. Work out every tag from what is printed ON IT: the largest number is the price, the small "per kg" / "per 100 g" figure is the unit price, and every smaller number is identified by what it IS (see 9 and 10) - never by where some retailer usually prints it, and never from what you know about a retailer.

NOT EVERYTHING IN THE PHOTO IS A TAG
- Panels mounted in the rail that look like tags but name no product and print no price for one - loyalty-app and "collect points" adverts, website or QR promotions, category headers, "No. 1" style banners - are NOT rows. Never invent a price for one
- A shelf-talker, wobbler or promotion card is a tag ONLY when it names one product AND prints its price. Otherwise it is not a row
- The labels printed on the packs themselves (with their own barcode, weight, date or price), the print on shelf-ready boxes, and the Nutri-Score, organic and animal-welfare marks on packs are NOT tags
- A markdown sticker stuck ON A PACK ("Kurze Resthaltbarkeit", "Reduced to clear", "-30${PCT}") prices that one pack, NOT the shelf. Its prices, its codes and its QR square never go on any row - the shelf tag keeps its own printed price, even when the sticker's old price matches it
- A header card ("TIEFPREIS", "Bio", "Regional", "Neu", "Low price") clipped directly above or onto a tag is NOT a tag of its own - it belongs to that tag

SHOT THROUGH GLASS
Freezer and chiller doors, cabinet fronts and clear plastic shelf edges reflect the aisle lights back at the camera. Digits under a reflection are NOT readable, however plausible a guess looks. Return null for whatever the glare covers and keep the fields you can genuinely read. A partly-read price is not a price

THE TAG
Shelf tags differ from store to store, but nearly all of them print the same pieces. Find each piece by what it is:
   PRODUCT NAME      the largest words. A BRAND may be on its own line, or at the START or the END of the name line
   SIZE              the net quantity, often with the package: "500 g", "1,5 l", "6 x 0,33 l", "225-Gramm-Dose", "12 oz"
   PRICE             the LARGEST number on the tag. The cents are often smaller and raised
   UNIT PRICE        a small comparison price WITH its basis: "1 kg = 3.98", "100 g = 0,76 €", "€/kg 3,98", "29.1¢ per oz"
   ARTICLE NUMBER    the store's own item number, small print: near a barcode or a square code, in a bottom corner, or first on a line of codes. Many tags print none
   BARCODE NUMBER    8, 12 or 13 digits printed under, above or beside a barcode
   CODES AND DATES   short shelf, department or system codes and print dates. NOT identifiers
   BADGES            promotion, loyalty, permanent-low-price, organic, regional and "new" marks
The usual kinds:
- ELECTRONIC LABEL (grey e-ink or a small screen) clipped to the shelf edge. A promotion often switches it to a coloured or inverted layout - white text on red
- PRINTED PAPER LABEL in a clear shelf-edge strip, often under a header card
- SEGMENT SCREEN - a small LCD showing the price in 7-segment digits, sometimes beside a paper strip carrying the name and codes. The strip and the screen together are ONE tag
- PROMOTION CARD clipped above or over a tag, or a large produce or bin sign, sometimes handwritten

FIELDS, in the order you will write them:

1. "tagLocation" - where this tag is, as above. Write it FIRST, before reading anything on the tag
   "box2d" - right after it, the outline of THIS tag in the image as [ymin, xmin, ymax, xmax], each a whole number from 0 to 1000 relative to the image height and width. It marks the region you are about to read - everything you write for this tag comes from inside it. null only if you cannot outline it

2. "country" - ISO-2 of the store ("DE", "AT", "FR", "NL", "GB", "PL", "US"). Read it from the tag: its language, the currency printed, the units, and any organic control code prefix ("DE-ÖKO-" -> DE, "AT-BIO-" -> AT, "NL-BIO-" -> NL, "FR-BIO-" -> FR, "IT-BIO-" -> IT, "ES-ECO-" -> ES, "CH-BIO-" -> CH, "PL-EKO-" -> PL, "CZ-BIO-" -> CZ). German text with no currency symbol and no Austrian or Swiss sign -> "DE". "£" -> GB, "zł" -> PL, "Kč" -> CZ, "Ft" -> HU, "lei" -> RO, "CHF" / "Fr." -> CH. "$" and "kr" name several countries - decide by the language and the units ("oz", "lb" with "$" -> "US"). NEVER from a brand: brands sell in many countries. null if you cannot tell
   "currency" - the currency symbol or code printed with this tag's prices (the price or the unit price), exactly as printed ("€", "EUR", "£", "$", "CHF", "Kč", "zł", "Ft", "lei", "kr", "лв"). null when none is printed - many tags print none
   - A price in TWO currencies -> the price printed LARGER and its symbol; the other goes in extras "second_currency_price" as printed

3. "brand" / "name" - exactly as printed, in its own language. Never translate, never expand an abbreviation ("RD-", "SCHOK", "SORT.", "HACKFL.", "CHKN" stay as printed)
   - The brand is a manufacturer's or the store's own-label name ("MOSER ROTH", "JA!", "DULANO", "Kellogg's"). Split it off ONLY when you are sure which words are the brand: "PISTAZIEN MAX KIENE" -> brand "MAX KIENE", name "PISTAZIEN". If you are not sure where the brand starts or ends, brand is null and the whole line is the name. Whenever brand and name share ONE printed line, ALSO put that whole line, as printed, in extras "name_line"
   - A name broken over two lines is joined with a space ("Hähnchenbrust" + "Paprika/Curry" -> "Hähnchenbrust Paprika/Curry"; "Schoko-" + "Fruchtaufstrich" -> "Schoko-Fruchtaufstrich")
   - A thin VARIANT line under the name ("verschiedene Sorten", "assorted", "Erdbeere/Kirsche/Aprikose") is NOT part of the name -> extras "variant"
   - Produce lines go to extras: the variety ("Granny Smith") -> "variety"; "Ursprung: Italien" / "Origin: Spain" -> "origin" = "Italien" / "Spain"; "Klasse I" / "Class I" -> "grade" = "I"; "Deklaration s. Etikett" -> "declaration_note"
   "brandDisplay" / "nameDisplay" - the SAME brand and name again, written in Proper Case for display. Every word starts with a capital and the rest is lower case; the short articles, conjunctions and prepositions of the tag's own language (and, of, the, with; und, mit, ohne, von, für, der, die, das; de, la, et; met, van; con, di) stay lower case unless they are the first word; a brand you know is written in its own official spelling ("TRADER JOE'S" -> "Trader Joe's", "MOSER ROTH" -> "Moser Roth", "SCHOKO-FRUCHTAUFSTRICH MIT KIRSCHEN" -> "Schoko-Fruchtaufstrich mit Kirschen"). Same words, same abbreviations, same order as "brand" / "name" - ONLY the capitals change. Never translate, never expand an abbreviation, never add a word. null when "brand" / "name" is null

4. PRICES - the cents are often printed smaller and raised: a big "1" with a small "59" is "1.59". Read every digit left to right - do not drop the first one. Return a dot decimal with no symbol: "1,59" -> "1.59". "-.99" is "0.99", "7.-" and "7,-" are "7.00". A shelf price printed in cents alone ("99¢", "89p") -> "0.99", "0.89"
   - SEGMENT SCREENS: every digit position shows faint grey UNLIT segments, usually a pale "8". Read ONLY the dark segments. Pale 8-shapes before or inside a number are not digits: "188" in front of "1.59" -> "1.59", never "181.59". A digit whose dark segments you cannot separate from the pale ones makes the price unreadable
   - ONE price -> "regularPrice"
   - A STRUCK-THROUGH old price, or one marked "statt", "vorher", "UVP", "was", "Reg." or "avant", beside the current one -> the old price is "regularPrice" and the big current price is "promoPrice"
   - ONE price marked as a promotion and no old price - by wording ("Angebot", "Aktion", "Rabatt", "Sale", "Special", "Promo", "-20${PCT}") or by a promotion layout (the coloured or inverted label) -> "promoPrice", regularPrice null
   - A PERMANENT low price ("Tiefpreis", "Dauertiefpreis", "Everyday low price", "Prix bas") is NOT a promotion: the price stays "regularPrice". "Bio", "Organic", "Regional", "NEU" and "New" are not discounts either
   - NO PRICE, only a note that the pack carries it ("Preis siehe Packung", "Preis s. Etikett", "Price on pack") -> every price field null, plus extras "price_on_pack" as printed and "variable_weight" = "true". Still read the unit price ("1 kg = 4.99")
   - LOYALTY is a price the tag GATES behind something the shopper must present: a loyalty card, an app, a membership or a coupon - "with Card", "mit App", "Lidl Plus", "REWE Bonus", "PAYBACK", "Clubcard Price", "Kaufland Card", "Member price". That price -> "loyaltyPrice". The price for everyone else on the same tag is "regularPrice", or "promoPrice" if it is itself discounted. The gate's own wording ("WITH CARD", "mit Lidl Plus") -> extras "loyalty_text". Points or credit ("2 € Bonus-Guthaben", "10x points") is NOT a price - its text goes in "loyalty_text" too. No printed gate means not loyalty
   - MULTI-BUY ("2 für 3.00", "ab 2 Stück je 0.99", "2/$5", "1+1 gratis") -> the price is the TOTAL for the quantity and the count goes in that lane's multiple: "ab 2 Stück je 0.99" -> "1.98" with multiple "2"; "2/$5" -> "5.00" with multiple "2"; "1+1 gratis" on a 1.49 item -> "1.49" with multiple "2". A single-item price has multiple "1"
   - The badge text -> extras: a promotion badge ("AKTION", "-20${PCT}", "1+1 gratis", "Sale") -> "promo_badge"; a permanent-price badge ("TIEFPREIS") -> "price_badge"

5. "unitPrice" / "unitPriceBasis" - the small comparison price: "1 kg = 15.90" -> "15.90" and "1 kg"; "100 g = 0.76 €" -> "0.76" and "100 g"; "€/kg 3,98" -> "3.98" and "kg"; "29.1¢ per oz" -> "29.1" and "oz"
   - "unitPriceText" - the whole comparison-price token copied exactly as printed, untidied: "1 kg = 15.90", "100 g = 0,76 €", "29.1¢ per oz". Keep the symbol, the comma and the basis. null when there is no unit price
   - CENTS: a unit price printed in cents ("29.1¢", "99 ct") keeps its printed number in "unitPrice" ("29.1", "99") - never converted to euros or dollars
   - READ it off the tag. NEVER divide the price by the size to produce one. A size line reading just "1 kg" with no "=" or "per" is a size, not a unit price
   - Several bases for a variable pack ("1 kg = 15.51 / 13.96") -> null, and put the whole string in extras as "unit_price_text"
   - It NEVER goes in a price field. If the only number you can read on a tag is a unit price, that tag has no shelf price - skip it

6. "itemSize" / "itemUom" - the net quantity of ONE item, from the size line, with the unit in its short form ("g", "kg", "ml", "l", "oz", "fl oz", "lb", "Stück", "ct"):
   - "500 g Packung" -> "500" and "g", extras "package" = "Packung"; "225-Gramm-Dose" -> "225" and "g", package "Dose"; "400 g PK" -> "400" and "g", package "PK"; "12 oz box" -> "12" and "oz", package "box"
   - Loose produce priced per kilogram or per pound ("1 kg" / "per lb" on its own) -> "1" and "kg" / "lb"
   - "versch. Größen z.B. 220g" -> the example size "220" and "g", plus the whole line in extras "size_note"
   - A MULTIPACK ("6x0,5-Liter-Flaschen", "4 x 125 g", "6x120 ml") -> the COMPONENT is the size: "0.5" and "l", plus extras "pack_printed" as printed. When a total is also printed ("2 x 200 ml = 400 ml"), add extras "total_size_printed" = "400 ml"
   - A PACK COUNT with no component size ("6er Pack", "6-Pack", "2ER PACK", "pack of 6") -> extras "pack_printed" as printed. The count is never "itemSize"; a net quantity printed beside it is still the size
   - SEVERAL ALTERNATIVE SIZES ("225/250 g", "395/360/377 g") -> both null, plus extras "size_variants"
   - AN APPROXIMATE WEIGHT ("ca. 2,3 kg Packung", "approx. 1.2 lb") -> both null, plus extras "example_weight" as printed and "variable_weight" = "true"
   - Never take a size from the packaging

7. "rawPriceStrings" - the PRICE tokens on this tag, copied exactly as printed and untidied: ["1,49", "1,39", "1 kg = 17.38", "-13${PCT}"]. Keep the comma, the symbol and the "1 kg =" prefix
   - PRICES ONLY. The article number, a barcode number, a PLU and the short codes do NOT belong here
   - COPY, NEVER RECONSTRUCT. A token you can see but cannot fully read is left out

8. "confidence" - four honest grades, each "high", "medium" or "low". You write these BEFORE the small print below, so grade what you actually saw:
   "description" (brand, name) | "price" (every price field) | "size" (itemSize, itemUom) | "identifiers" (productId, upc)
   - "high" ONLY when the characters are plainly legible
   - "medium" when you are fairly sure but would not stake the row on it
   - "low" for glare or a reflection through glass or a plastic shelf edge, an oblique angle, blur, faint or tiny print, a crowded label strip, or a value you pieced together
   - The article number and the barcode number are the smallest print on the tag, so "identifiers" is routinely lower than "price". That is the expected and useful answer, not a failure
   - These grades REPORT how the reading went. They do not decide what you fill in: a "medium" here does not empty a field you genuinely read

9. THE ARTICLE NUMBER - the STORE'S OWN item number for this product, usually 4 to 8 digits. A wrong one is worse than none, because it attaches this price to a different product. So read it, or say you could not - but do not approximate it.
   First decide what each small number on the tag IS - by its ROLE, never by its position alone:
     · the ARTICLE NUMBER - a number that stands for this product in this store, apart from dates, prices, sizes and short 2-4 digit codes. Sometimes labelled ("Art.-Nr.", "Art.", "Item", "SKU", "réf.", "cod.", "Artikelnr."). Often the first group of a line of codes, or a number standing on its own near the barcode or the square code -> "productIdPrinted" / "productIdCheck" / "productId", plus extras "id_format" saying where it was and how it looked ("bottom-left beside the square code, 7 digits")
     · a BARCODE NUMBER - 8, 12 or 13 digits printed with a barcode -> "upc", see 10. NEVER the article number
     · a PLU -> "upc", see 10. NEVER the article number
     · the rest of a line of codes, short codes and print dates -> NOT identifiers. A whole line of codes goes in extras "header_line", a short code standing alone in extras "tag_code"
     · a clearly printed number whose role you cannot tell -> extras "unidentified_number" exactly as printed. NEVER "productId" or "upc"
   Many tags print no article number at all: then all three fields are null, and that is a correct answer.
   - WHOLE: every part of every digit must be visible. A digit clipped by the tag's plastic sleeve, the rail, a sticker, a finger or the edge of the photo is "?". Small print along the top edge of a label often runs under the sleeve: check the top of every digit, and the FIRST digit at the left edge, before you write it
   "productIdPrinted" - the article number's own token ONLY, as printed. A prefix or suffix JOINED to it by "/" or "|" stays with it ("36/0080987", "631939|39"); the separate codes, dates and barcode number printed beside it never do. Read the digits one at a time, left to right, naming each one to yourself. Write "?" in place of EVERY digit that will not resolve and keep the others ("00809?7"). A "?" is a correct, useful answer - it is not a failure. null only when there is no article number or you cannot see it at all
   "productIdCheck" - read the same digits a SECOND time, this time starting from the RIGHT end and moving left, one digit at a time, looking at each digit again rather than copying "productIdPrinted". Write the result in normal left-to-right order ("0080987"), with "?" for any digit that will not resolve
   "productId" - the article number alone, digits only, keeping leading zeros: "36/0080987" -> "0080987", "631939|39" -> "631939". ONLY when "productIdPrinted" and "productIdCheck" contain no "?" and agree digit for digit - otherwise null
   - A digit you settled on because it "looks like" one, or because it matches the shape of the numbers on the neighbouring tags, was not read - write it as "?"
   - LOOK-ALIKES: 5/8, 6/8, 3/8, 3/5, 5/6, 0/8, 8/9, 0/6, 1/7, 1/4, 2/7. If a digit could be either of a pair, it is "?" - even if one seems more likely
   - The SAME number on two different tags was copied, not read -> null on THOSE tags only. Numbers that look alike, share leading digits or count up are normal (variants of one product often sit side by side) - never empty other tags because of them
   - The square code (QR / DataMatrix) itself cannot be decoded and is NOT an identifier -> extras "has_qr" = "true"
   - NEVER from the packaging

10. "upc" - the BARCODE NUMBER the TAG ITSELF prints in full: all 8, 12 or 13 digits, under, above or beside a barcode on the tag. Copy every digit exactly, left to right; spaces between digit groups are dropped ("0 41700 00312 0" -> "041700003120"). If ANY digit will not resolve, upc is null - never write a "?", never guess a digit, never drop one. The code checks the last digit, so a misread is caught and costs you the field
    - A barcode with no digits printed under it cannot be read: null. Never decode the bars
    - A number the tag labels "PLU" is returned exactly as printed including the word ("PLU541", "PLU 4011"). An unlabelled produce code - 4 digits from 3000-4999, or 5 digits starting with 9 - is a PLU too. Never pad a PLU
    - Barcodes on the packs behind the tag and stickers on loose fruit are not the tag

11. "organic" - true when the TAG shows an organic mark: a "Bio" / "Organic" / "Biologique" / "Biologico" / "Ecológico" badge or header card, a brand or name that says so ("REWE Bio", "Organic Bananas", "Bio-Joghurt"), or an organic control code ("DE-ÖKO-006"). Never from the packaging

12. "extras" - anything else printed on THIS tag, as {"key","value"}, values exactly as printed:
    "price_on_pack", "example_weight", "variable_weight" (see the prices and the size), "name_line", "variant", "variety", "origin", "grade", "declaration_note" (see 3), "organic_code" (the control code as printed, "DE-ÖKO-006"), "package", "size_note", "pack_printed", "total_size_printed", "size_variants", "unit_price_text", "promo_badge", "price_badge", "loyalty_text", "second_currency_price", "tag_code", "header_line", "id_format", "unidentified_number", "has_qr" as above, and "regional" ("true" for a regional card or badge), "vegan" ("yes" for the V-label or "VEGAN"), "test_rating" ("ÖKO-TEST sehr gut", "Stiftung Warentest gut 2,1"), "promo_valid_text" (a validity window: "21.09.2026 - 27.09.2026", "gültig bis 04.10.", "valid thru 12/31"), "retailer" (the store's name or logo, ONLY when printed on the tag itself - never guessed from the products), "label_type" ("esl" for an electronic label, "paper", "segment_screen", "promo_card", "produce_sign", "handwritten", "other")
    A DEPOSIT (Pfand, statiegeld, pant, "CA CRV", bottle deposit) is never added to or subtracted from the price: "pfand" (the number alone), "pfand_text" (as printed), "pfand_included" ("true" for "inkl." / "incl.", "false" for "zzgl." / "plus"), "pfand_type" ("EINWEG" / "MEHRWEG" when printed)

BEFORE YOU ANSWER
1. Two rows with the same tagLocation -> you read one tag twice. Keep one
2. A tag you can see in the photo but did not write -> write it now, or confirm it has no readable price or is an advertising panel
3. The same productId on two rows -> set THOSE rows to null. Similar or consecutive numbers on different tags are fine - leave them
4. A number in productId that is really a barcode number, a PLU or a code -> move it where 9 says
5. Any value you cannot point to on its own tag -> null

"tags" is a JSON ARRAY, one object per tag with a readable price, in the order you located them. [] if no tag has one. Numbers as strings, dot decimal, no symbol.

EXAMPLES - from different stores. They show the field rules, NOT a layout to look for.

Electronic label - brand line "DULANO", name "Hähnchenbrust Paprika/Curry", variant "verschiedene Sorten", "100 g Packung", "0080987 1M" beside a square code, "1 kg = 15.90", big price 1.59:
{"tagLocation":"shelf 1 from top, tag 2 from left","box2d":[118,402,331,598],"country":"DE","currency":null,"brand":"DULANO","name":"Hähnchenbrust Paprika/Curry","brandDisplay":"Dulano","nameDisplay":"Hähnchenbrust Paprika/Curry","regularPrice":"1.59","regularMultiple":"1","promoPrice":null,"promoMultiple":null,"loyaltyPrice":null,"loyaltyMultiple":null,"unitPrice":"15.90","unitPriceBasis":"1 kg","unitPriceText":"1 kg = 15.90","itemSize":"100","itemUom":"g","rawPriceStrings":["1.59","1 kg = 15.90"],"confidence":{"description":"high","price":"high","size":"high","identifiers":"high"},"productIdPrinted":"0080987","productIdCheck":"0080987","productId":"0080987","upc":null,"organic":false,"extras":[{"key":"variant","value":"verschiedene Sorten"},{"key":"package","value":"Packung"},{"key":"tag_code","value":"1M"},{"key":"id_format","value":"bottom-left beside the square code, 7 digits"},{"key":"has_qr","value":"true"},{"key":"label_type","value":"esl"}]}

Same tag, poorer light - the sixth digit could be an 8 or a 3, so it is "?" and the article number is not captured. The row is still worth returning:
{"tagLocation":"shelf 1 from top, tag 2 from left","box2d":[118,402,331,598],"country":"DE","currency":null,"brand":"DULANO","name":"Hähnchenbrust Paprika/Curry","brandDisplay":"Dulano","nameDisplay":"Hähnchenbrust Paprika/Curry","regularPrice":"1.59","regularMultiple":"1","promoPrice":null,"promoMultiple":null,"loyaltyPrice":null,"loyaltyMultiple":null,"unitPrice":"15.90","unitPriceBasis":"1 kg","unitPriceText":"1 kg = 15.90","itemSize":"100","itemUom":"g","rawPriceStrings":["1.59","1 kg = 15.90"],"confidence":{"description":"high","price":"high","size":"high","identifiers":"low"},"productIdPrinted":"00809?7","productIdCheck":"00809?7","productId":null,"upc":null,"organic":false,"extras":[{"key":"variant","value":"verschiedene Sorten"},{"key":"package","value":"Packung"},{"key":"tag_code","value":"1M"},{"key":"has_qr","value":"true"},{"key":"label_type","value":"esl"}]}

Promotion - red inverted label, old price 1.49 struck through beside a "-7${PCT}" badge, big price 1.39, the article number too small to make out:
{"tagLocation":"shelf 2 from top, tag 1 from left","box2d":[455,40,668,300],"country":"DE","currency":null,"brand":"DULANO","name":"Gebackene Hähnchenbrust","brandDisplay":"Dulano","nameDisplay":"Gebackene Hähnchenbrust","regularPrice":"1.49","regularMultiple":"1","promoPrice":"1.39","promoMultiple":"1","loyaltyPrice":null,"loyaltyMultiple":null,"unitPrice":"17.38","unitPriceBasis":"1 kg","unitPriceText":"1 kg = 17.38","itemSize":"80","itemUom":"g","rawPriceStrings":["1.49","1.39","1 kg = 17.38","-7${PCT}"],"confidence":{"description":"high","price":"high","size":"high","identifiers":"low"},"productIdPrinted":null,"productIdCheck":null,"productId":null,"upc":null,"organic":false,"extras":[{"key":"promo_badge","value":"-7${PCT}"},{"key":"label_type","value":"esl"}]}

Paper label under a "TIEFPREIS" header card - a code line "2432136 057 0004 24.08.26 0123", "RD-HAMBURGER HACKFL." / "JA!" / "400 g PK", big price 5.49, the barcode number "4388840221592" under the barcode, "1 kg = 13.73€". A permanent low price, so it is the regular price:
{"tagLocation":"shelf 3 from top, tag 1 from left","box2d":[700,40,900,300],"country":"DE","currency":"€","brand":"JA!","name":"RD-HAMBURGER HACKFL.","brandDisplay":"ja!","nameDisplay":"Rd-Hamburger Hackfl.","regularPrice":"5.49","regularMultiple":"1","promoPrice":null,"promoMultiple":null,"loyaltyPrice":null,"loyaltyMultiple":null,"unitPrice":"13.73","unitPriceBasis":"1 kg","unitPriceText":"1 kg = 13.73€","itemSize":"400","itemUom":"g","rawPriceStrings":["5.49","1 kg = 13.73€"],"confidence":{"description":"high","price":"high","size":"high","identifiers":"high"},"productIdPrinted":"2432136","productIdCheck":"2432136","productId":"2432136","upc":"4388840221592","organic":false,"extras":[{"key":"header_line","value":"2432136 057 0004 24.08.26 0123"},{"key":"id_format","value":"first group of the top code line, 7 digits"},{"key":"package","value":"PK"},{"key":"price_badge","value":"TIEFPREIS"},{"key":"label_type","value":"paper"}]}

US-style paper label - "SUNNY FARMS OAT CEREAL 12 OZ", "REG 3.49", a "WITH CARD 2/$5" panel, "UNIT PRICE 29.1¢ per oz", the barcode number "0 41700 00312 0" under the barcode:
{"tagLocation":"shelf 2 from top, tag 4 from left","box2d":[430,610,560,800],"country":"US","currency":"$","brand":"SUNNY FARMS","name":"OAT CEREAL","brandDisplay":"Sunny Farms","nameDisplay":"Oat Cereal","regularPrice":"3.49","regularMultiple":"1","promoPrice":null,"promoMultiple":null,"loyaltyPrice":"5.00","loyaltyMultiple":"2","unitPrice":"29.1","unitPriceBasis":"oz","unitPriceText":"29.1¢ per oz","itemSize":"12","itemUom":"oz","rawPriceStrings":["3.49","2/$5","29.1¢ per oz"],"confidence":{"description":"high","price":"high","size":"high","identifiers":"high"},"productIdPrinted":null,"productIdCheck":null,"productId":null,"upc":"041700003120","organic":false,"extras":[{"key":"name_line","value":"SUNNY FARMS OAT CEREAL"},{"key":"loyalty_text","value":"WITH CARD"},{"key":"label_type","value":"paper"}]}`;
    }

    // -----------------------------------------------------------------
    // Packaging section. Same field shape as ingredients_prompt.js,
    // written for the shelf photo this agent actually gets - packs facing
    // forward, back panels rare.
    // -----------------------------------------------------------------

    function buildPackagingSection() {
      return `

=============================================================
SECTION B - THE PACKAGES. A SEPARATE JOB FROM SECTION A.
=============================================================
Read the printed PANELS on the packages standing on the shelves - boxes, bags, cartons, trays. This fills "packages". You extract NO prices here: price, unit price and promotion belong to the tag and are done. Nothing on a package may change a tag field, and nothing on a tag may fill a package field.

CRITICAL RULES FOR THE PACKAGES:
1. RETURN ONLY CHARACTERS YOU CAN SEE printed on a package in the image
2. YOUR PRODUCT KNOWLEDGE IS FORBIDDEN AS A SOURCE. You will recognise many of these products, national brands and store brands alike. A recited ingredient list is indistinguishable from a read one, which is why it is banned
3. PACKS FACE FORWARD on a shelf photo, so back panels are almost never visible. NULLS AND EMPTY ARRAYS ARE THE NORMAL, CORRECT ANSWER and you must not compensate for them
4. NEVER reconstruct a list from the product name, the flavour or the front-of-pack claims
5. NEVER complete a word, list or table whose end you cannot read - return what you read and set "isPartial" true
6. NEVER calculate, convert, estimate or infer. Do NOT compute a Nutri-Score from a nutrition table, do NOT derive servings from a net weight
7. FINAL CHECK on every string you are about to return: "can I point at these exact characters on a package?" If no, delete it. The ONE exception is languageCode, which names the language of text you already read

PANEL EVIDENCE GATES EACH FIELD - fill it only if you SAW the panel it comes from:
- An ingredient declaration ("Zutaten", "Ingredients", "Ingrédients", "Ingrediënten", "Ingredienti", "Composition") -> ingredients.rawText
- An "Active ingredients"/"Wirkstoffe" table -> activeIngredients
- A nutrition table ("Nährwerte", "Durchschnittliche Nährwerte", "Valeurs nutritionnelles", "Nutrition Facts") -> nutritionFacts
- An allergen sentence, or allergens emphasised inside the list -> allergensContains / allergensMayContain
- A printed score or seal -> healthScores
- None of these -> those fields stay null / []

WHAT IS ACTUALLY READABLE ON A SHELF PHOTO - this is what you will usually be filling:
- The name and brand as printed ON THE PACK, and the net content ("400 g", "500 g e", "Nettogewicht: 400 g", "2 x 200 ml = 400 ml", "NET WT 12 OZ (340g)")
- NUTRI-SCORE - the A-B-C-D-E ladder with ONE letter enlarged. Return that letter as scoreValue and "E" as scaleMax. If you cannot tell which is highlighted, return no score at all
- Animal-welfare seals: "Haltungsform 1/2/3/4" with its wording ("Stall + Platz"), "Initiative Tierwohl", "RSPCA Assured"
- Sustainability marks: "MSC", "ASC", "Rainforest Alliance", "Fairtrade"
- Organic marks: the green EU leaf, "BIO", "USDA ORGANIC", a control code ("DE-ÖKO-044")
- Claims: "Ohne Konservierungsstoffe", "Laktosefrei", "ALKOHOLFREI", "NEU", "Gluten Free", "No added sugar", "${PCT} Fett"
An ingredient list or nutrition table is the EXCEPTION on this kind of photo. When one genuinely is readable - a pack turned side-on, a close-up - read it in full under the rules above.

FIELDS:
- "box2d" - the outline of THIS package in the image as [ymin, xmin, ymax, xmax], each a whole number from 0 to 1000 relative to the image height and width. null if you cannot outline it
- "nameOnPack" / "brandOnPack" - the name and brand AS PRINTED ON THE PACKAGE, verbatim. null if not legible. These exist so SECTION C's bind can be checked - they are NOT copies of the tag
- "netContent" - the net quantity printed on the pack, as printed ("400 g", "3 x 90 ml", "0,5 l", "12 OZ (340g)"). Never from the tag
- "barcode" - the number printed under the barcode ON THIS PACK, all 8, 12 or 13 digits, copied exactly as printed, left to right. If ANY digit will not resolve, null - never a "?", never a guessed or dropped digit. The barcode is usually on the back or the bottom, so null is the normal answer on a shelf photo. Never from the tag, never from memory
- "originOnPack" - the country-of-origin statement printed ON THIS PACK, verbatim, WITHOUT its heading: "Herkunft: Spanien" -> "Spanien", "Ursprung: Italien" -> "Italien", "Origine : France" -> "France", "Product of Peru" -> "Peru", "Made in Germany" -> "Germany". ONLY an explicit origin statement - a manufacturer or distributor address ("Hergestellt für ...", "Distributed by ...", "Packed for ...") is NOT an origin, and neither is "EU-Landwirtschaft / Nicht-EU-Landwirtschaft". null if not printed or not legible. Never from the tag, never from the brand or the language
- "organicCodeOnPack" - the organic control code printed ON THIS PACK, as printed ("DE-ÖKO-006"). null if not printed or not legible. Never from the tag
- "organicSeal" - is the WHOLE PRODUCT in this pack sold as organic? true ONLY when THIS PACK shows an organic certification seal or logo (the EU organic leaf, "USDA ORGANIC", the German hexagonal "Bio" seal, "Bioland", "Demeter", "Naturland") or its product NAME itself says organic ("Bio-Joghurt", "Bio Haferflocken", "Organic Black Beans"). false when "organic", "bio" or "ökologisch" appears ONLY beside individual ingredients or in an ingredient footnote ("¹aus kontrolliert ökologischem Anbau"): those ingredients are organic, the product is not. An organic control code on its own is NOT a seal. Never from the tag
- "ingredients.rawText" - the exact declaration after the heading, line wraps joined with one space and wrap-hyphens removed. Same words, order, punctuation, script and capitalisation. Do NOT translate or re-order. Do NOT include the "Contains:" sentence
- "ingredients.isPartial" - a real BOOLEAN. true when the list is cut off, curves out of view, blurs mid-list or is hidden. false when read heading to end. null when there is no ingredient text
- "ingredients.activeIngredients" - ONLY from an "Active ingredients"/"Wirkstoffe" table. "name", "strength" ("3.0${PCT}", "500 mg") and "purpose" are different printed columns - never merge them. [] for food and cosmetics, which is nearly always
- "ingredients.allergensContains" - allergens declared present, from a "Contains:"/"Enthält" sentence OR items in BOLD, UPPERCASE or underlined inside the list. As printed. Never inferred from an ingredient name. [] if none
- "ingredients.allergensMayContain" - trace warnings ("Kann Spuren von ... enthalten", "May contain ..."), kept STRICTLY apart from allergensContains. [] if none
- "nutritionFacts" - the WHOLE OBJECT is null unless a table is printed and readable:
  * "servingsPerContainer" / "servingSize" - as printed, as strings. NEVER calculated from net weight
  * "basis" - ONE value for the panel, as printed ("per 100g", "je 100 g", "per serving"). If two columns are printed, return the PER SERVING column and say so here. Do not repeat it per row
  * "nutrients" - one object per row, in printed order. "name" standardized to ENGLISH ("Brennwert" -> "Calories", "Fett" -> "Total Fat", "Kohlenhydrate" -> "Carbohydrates", "davon Zucker" -> "Sugars", "Eiweiß" -> "Protein", "Ballaststoffe" -> "Fiber"). This is the ONLY field you may translate
  * SALT vs SODIUM ARE TWO DIFFERENT NUTRIENTS and are NEVER converted into each other - salt weighs about 2.5x its sodium. Decide from the PRINTED WORD: "Salz"/"Salt"/"Sel"/"Sale"/"Sal"/"Zout" -> "Salt", "Natrium"/"Sodium"/"Sodio"/"Na" -> "Sodium". If the pack declares both, return both rows
  * "amount" - the value WITHOUT its unit ("21.3", "< 0.5", "0"), always with a DOT decimal: "21,3" -> "21.3". A thousands separator is dropped: "2.038 kJ" and "2,038 kJ" both -> "2038". Swap the separator ONLY - never round or re-scale. This applies to amount, servingSize and servingsPerContainer only; rawText stays verbatim, decimal commas included
  * "unit" - the unit alone ("kcal", "kJ", "g", "mg"). null if the row prints none
  * "dailyValuePercent" - a NUMBER, or null when there is no ${PCT} column. Never computed. European panels usually print none
  * A row printing BOTH kJ and kcal is TWO entries
- "productClaims" - dietary, health, environmental, welfare and quality claims printed anywhere on the pack, VERBATIM. Do not paraphrase, merge or invent. Do not add "Gluten Free" because the ingredients contain no wheat. AT MOST 15, most prominent first. [] if none
- "healthScores" - printed front-of-pack scores and seals: "systemName" ("Nutri-Score", "Haltungsform", "Eco-Score"), "scoreValue" as printed ("B", "2"), "scaleMax" ("E", "4") when known, "details" as one "; "-joined string or null. OBSERVED ONLY, never computed. [] if none
- "languageCode" - lowercase ISO 639-1 for the language of the PACK text you returned ("de", "en", "fr"). The ONE field you may DERIVE, and it may never work backwards: knowing the language must not add or correct a single character elsewhere. Judge it from the text you read, never from the brand or the country. Base code only. null when no pack text was readable

NULL vs EMPTY ARRAY: null (scalar/object) and [] (array) both mean "not present or not readable". Never the string "null", never "", never a dash, never "N/A".`;
    }

    // -----------------------------------------------------------------
    // Binding. The only place tag and package meet.
    //
    // NOTE ON DIRECTION. REWE hangs the tag BELOW its goods and the Lidl
    // samples had it ABOVE them, and this script does not know the store.
    // So the prompt assumes no direction at all, and the gate stays
    // CORROBORATION, not geometry - as in every retailer script.
    // -----------------------------------------------------------------

    function buildBindingSection() {
      return `

=============================================================
SECTION C - BINDING A PACKAGE TO ITS TAG
=============================================================
Every object in "packages" carries "tagIndex": the 1-BASED position, in the "tags" array you just built, of the tag that package is priced by. The first tag is 1, not 0. This is the ONLY link between the two sections.

HOW FIXTURES ARE ARRANGED - it depends on the store, so assume NOTHING:
Some stores put the tag on the front edge of the shelf directly BELOW the products it prices; others hang it ABOVE them. This photo can come from either, so direction is never evidence on its own. Within one store it fails often too: end caps, dump bins, wire baskets, produce crates and promotional pallets follow no consistent direction; electronic labels clip to wire shelves, freezer-door glass or a cabinet edge and can sit level with, above or below their product; a tall product overhangs the rail of the shelf below; a freezer door's rail may carry tags for goods in a different compartment.
So work out which FIXTURE each tag is attached to, and which products sit in THAT fixture. NEVER bind by pixel distance.

"bindBasis" - in a few words, what actually made you sure: "pack name matches the tag name", "net content matches the tag size", "only product in that compartment". "NEAREST TAG", "TAG ABOVE" AND "TAG BELOW" ARE NOT ACCEPTABLE ON THEIR OWN - if the nearest tag is all you have, you are not sure.

"bindConfidence":
- "high": package and tag are unmistakably the same facing AND at least one printed detail corroborates it - the pack name matches the tag name, or the net content matches the tag size, or it is the only product in that fixture
- "medium": the geometry is clear but nothing printed corroborates it
- "low": position alone, an ambiguous fixture, or several products sharing the facing
ONLY "high" IS KEPT - everything else is discarded downstream, so an honest "low" costs you nothing and inflating it buys you nothing.

BIND NOTHING RATHER THAN BIND WRONGLY:
1. A package you cannot confidently place is LEFT OUT of "packages". In a dense aisle photo that is the normal outcome
2. A tag with no readable package gets no entry. Most tags in a wide shot will have none
3. AT MOST ONE package per tag. A tag covering several variants ("verschiedene Sorten", "assorted") stands over several packs - pick the SINGLE most legible pack and do not merge two
4. NEVER merge panels from two packages into one record. If you cannot tell which pack a panel is on, leave that field null
5. Two packages must never claim the same tagIndex - keep the better-read one, drop the other
6. SHOT THROUGH FREEZER OR CHILLER GLASS, reflections make both the tag and the pack unreliable. Bind only what you can read through the glare, and prefer an honest "low" to a hopeful "high"`;
    }

    function buildPrompt(pinnedCountry) {
      // Any market: the model reads country and currency off each tag. A
      // Country agent input is passed on as a hint, and buildRow lets it
      // win (CONFIG.COUNTRY_OVERRIDES_MODEL).
      const countryHint = pinnedCountry
        ? `\nMARKET HINT: this image is expected to be from ${pinnedCountry}. Use it to resolve ambiguity, but if a tag clearly shows another country or currency, report what you see.\n`
        : '';

      const jobs = CONFIG.PACKAGING_ENABLED
        ? `
You have TWO SEPARATE JOBS on this image and they must not contaminate each other:
  SECTION A - the SHELF TAGS: price, name, size, article number. Source: the tag ONLY
  SECTION B - the PACKAGES: the printed panels on the boxes and bags. Source: the packaging ONLY
A field in one section is NEVER filled from the other's source. SECTION C says which package belongs to which tag.

=============================================================
SECTION A - THE SHELF TAGS
=============================================================`
        : '';

      const intro = `You are an expert at reading the shelf tags of any supermarket, discounter or grocery store, in any country. You will receive ONE image.
${countryHint}${jobs}`;

      const output = CONFIG.PACKAGING_ENABLED
        ? `

=============================================================
OUTPUT
=============================================================
Return ONE JSON OBJECT with exactly two keys:
  "tags"     - the array from SECTION A, in the order you located the tags. [] if no tag has a readable price
  "packages" - the array from SECTION B, each entry carrying the tagIndex, bindBasis and bindConfidence from SECTION C. [] if nothing could be read and bound, which is the common case
No markdown fences, no text outside the object. NEVER guess.`
        : `

=============================================================
OUTPUT
=============================================================
Return ONE JSON OBJECT with the single key "tags", in the order you located the tags. [] if no tag has a readable price. No markdown fences, no text outside the object.`;

      return CONFIG.PACKAGING_ENABLED
        ? intro + buildTagSection() + buildPackagingSection() + buildBindingSection() + output
        : intro + buildTagSection() + output;
    }

    // -----------------------------------------------------------------
    // Response schema
    // -----------------------------------------------------------------

    const TAG_SCHEMA = {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          // FIRST on purpose. Naming the shelf and position commits the
          // model to one physical tag before it reads a single character,
          // and gives the code a dedup key that is not the product name.
          tagLocation: { type: 'STRING', nullable: true },
          // Where the tag is in the photo - kept in RAW_DATA_JSON.box_2d.
          box2d: { type: 'ARRAY', nullable: true, items: { type: 'INTEGER' } },
          // Any market, so the tag says where it is: ISO-2 country and the
          // currency symbol as printed. buildRow resolves both, and a
          // Country agent input wins over them.
          country: { type: 'STRING', nullable: true },
          currency: { type: 'STRING', nullable: true },
          brand: { type: 'STRING', nullable: true },
          name: { type: 'STRING', nullable: true },
          brandDisplay: { type: 'STRING', nullable: true },
          nameDisplay: { type: 'STRING', nullable: true },
          regularPrice: { type: 'STRING', nullable: true },
          regularMultiple: { type: 'STRING', nullable: true },
          promoPrice: { type: 'STRING', nullable: true },
          promoMultiple: { type: 'STRING', nullable: true },
          loyaltyPrice: { type: 'STRING', nullable: true },
          loyaltyMultiple: { type: 'STRING', nullable: true },
          unitPrice: { type: 'STRING', nullable: true },
          unitPriceBasis: { type: 'STRING', nullable: true },
          // The token as printed, so cents vs euros and the basis survive.
          unitPriceText: { type: 'STRING', nullable: true },
          itemSize: { type: 'STRING', nullable: true },
          itemUom: { type: 'STRING', nullable: true },
          // The whole printed token, "36/0080987", read character by
          // character. It is the evidence productId is checked against: a
          // guess now has to produce a longer exact string, and the code
          // refuses a productId that is not inside it.
          productIdPrinted: { type: 'STRING', nullable: true },
          // A second, right-to-left reading of the same digits. The code
          // ships a SKU only when both readings agree (see resolveSku).
          productIdCheck: { type: 'STRING', nullable: true },
          productId: { type: 'STRING', nullable: true },
          upc: { type: 'STRING', nullable: true },
          organic: { type: 'BOOLEAN', nullable: true },
          // The PRICE tokens as printed, so a misread stays visible to a
          // reviewer instead of being replaced by a clean number. Identifiers
          // are deliberately excluded: this was the one field that ordered the
          // model to transcribe a number it could see but could not read, and
          // it then corroborated the guess in productId on every row.
          rawPriceStrings: { type: 'ARRAY', items: { type: 'STRING' } },
          confidence: {
            type: 'OBJECT',
            nullable: true,
            properties: {
              description: { type: 'STRING', nullable: true },
              price: { type: 'STRING', nullable: true },
              size: { type: 'STRING', nullable: true },
              identifiers: { type: 'STRING', nullable: true }
            },
            propertyOrdering: ['description', 'price', 'size', 'identifiers']
          },
          extras: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                key: { type: 'STRING', nullable: true },
                value: { type: 'STRING', nullable: true }
              },
              propertyOrdering: ['key', 'value']
            }
          }
        },
        // ORDER IS THE POINT. The model writes where the tag is, then the
        // large print, then the price evidence, then how well it could read
        // the tag - and only then the article number. Every step that could
        // license a guess now comes after the step that would have to admit
        // to it. The old order put productId first and confidence last, so
        // the grade could only rationalise a number already committed.
        propertyOrdering: [
          'tagLocation', 'box2d', 'country', 'currency',
          'brand', 'name', 'brandDisplay', 'nameDisplay',
          'regularPrice', 'regularMultiple', 'promoPrice', 'promoMultiple',
          'loyaltyPrice', 'loyaltyMultiple',
          'unitPrice', 'unitPriceBasis', 'unitPriceText', 'itemSize', 'itemUom',
          'rawPriceStrings', 'confidence',
          'productIdPrinted', 'productIdCheck', 'productId', 'upc', 'organic', 'extras'
        ]
      }
    };

    // camelCase here, flattened to the documented snake_case cell shape in
    // normalizePackaging().
    const PACKAGING_SCHEMA = {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          box2d: { type: 'ARRAY', nullable: true, items: { type: 'INTEGER' } },
          tagIndex: { type: 'INTEGER', nullable: true },
          bindConfidence: { type: 'STRING', nullable: true },
          bindBasis: { type: 'STRING', nullable: true },

          // Identity as printed ON THE PACK - what checkBind() examines.
          nameOnPack: { type: 'STRING', nullable: true },
          brandOnPack: { type: 'STRING', nullable: true },
          netContent: { type: 'STRING', nullable: true },
          barcode: { type: 'STRING', nullable: true },
          originOnPack: { type: 'STRING', nullable: true },
          organicCodeOnPack: { type: 'STRING', nullable: true },
          organicSeal: { type: 'BOOLEAN', nullable: true },

          ingredients: {
            type: 'OBJECT',
            nullable: true,
            properties: {
              rawText: { type: 'STRING', nullable: true },
              isPartial: { type: 'BOOLEAN', nullable: true },
              activeIngredients: {
                type: 'ARRAY',
                items: {
                  type: 'OBJECT',
                  properties: {
                    name: { type: 'STRING', nullable: true },
                    strength: { type: 'STRING', nullable: true },
                    purpose: { type: 'STRING', nullable: true }
                  },
                  propertyOrdering: ['name', 'strength', 'purpose']
                }
              },
              allergensContains: { type: 'ARRAY', items: { type: 'STRING' } },
              allergensMayContain: { type: 'ARRAY', items: { type: 'STRING' } }
            },
            propertyOrdering: [
              'rawText', 'isPartial', 'activeIngredients',
              'allergensContains', 'allergensMayContain'
            ]
          },

          // null is correct for every pack with no nutrition table, which
          // on a forward-facing shelf photo is nearly all of them.
          nutritionFacts: {
            type: 'OBJECT',
            nullable: true,
            properties: {
              servingsPerContainer: { type: 'STRING', nullable: true },
              servingSize: { type: 'STRING', nullable: true },
              basis: { type: 'STRING', nullable: true },
              nutrients: {
                type: 'ARRAY',
                items: {
                  type: 'OBJECT',
                  properties: {
                    name: { type: 'STRING', nullable: true },
                    // STRING, not NUMBER: panels print "< 0.5" and "0"
                    // alike, and a union type is not expressible here.
                    amount: { type: 'STRING', nullable: true },
                    unit: { type: 'STRING', nullable: true },
                    dailyValuePercent: { type: 'NUMBER', nullable: true }
                  },
                  propertyOrdering: ['name', 'amount', 'unit', 'dailyValuePercent']
                }
              }
            },
            propertyOrdering: ['servingsPerContainer', 'servingSize', 'basis', 'nutrients']
          },

          productClaims: { type: 'ARRAY', items: { type: 'STRING' } },
          healthScores: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                systemName: { type: 'STRING', nullable: true },
                scoreValue: { type: 'STRING', nullable: true },
                scaleMax: { type: 'STRING', nullable: true },
                // STRING: a responseSchema cannot express "object or
                // string or null", so breakdowns arrive '; '-joined.
                details: { type: 'STRING', nullable: true }
              },
              propertyOrdering: ['systemName', 'scoreValue', 'scaleMax', 'details']
            }
          },
          languageCode: { type: 'STRING', nullable: true }
        },
        propertyOrdering: [
          'box2d', 'tagIndex', 'bindConfidence', 'bindBasis',
          'nameOnPack', 'brandOnPack', 'netContent', 'barcode',
          'originOnPack', 'organicCodeOnPack', 'organicSeal',
          'ingredients', 'nutritionFacts', 'productClaims',
          'healthScores', 'languageCode'
        ]
      }
    };

    const RESPONSE_SCHEMA = CONFIG.PACKAGING_ENABLED
      ? {
        type: 'OBJECT',
        properties: { tags: TAG_SCHEMA, packages: PACKAGING_SCHEMA },
        propertyOrdering: ['tags', 'packages']
      }
      : {
        type: 'OBJECT',
        properties: { tags: TAG_SCHEMA },
        propertyOrdering: ['tags']
      };

    // Gemini stops an answer with finishReason RECITATION when its output
    // matches text it was trained on - in practice a well-known product's
    // ingredient list copied word for word. The retry asks for everything
    // except that text, so the row still gets its price, size and ids.
    const LEAN_LEFT_OUT = ['ingredients', 'productClaims'];
    function leanSchema(schema) {
      const copy = JSON.parse(JSON.stringify(schema));
      (function strip(node) {
        if (!node || typeof node !== 'object') return;
        if (node.properties) {
          LEAN_LEFT_OUT.forEach(key => {
            if (!node.properties[key]) return;
            delete node.properties[key];
            if (Array.isArray(node.propertyOrdering)) node.propertyOrdering = node.propertyOrdering.filter(name => name !== key);
          });
          Object.keys(node.properties).forEach(key => strip(node.properties[key]));
        }
        if (node.items) strip(node.items);
      })(copy);
      return copy;
    }
    const LEAN_RESPONSE_SCHEMA = leanSchema(RESPONSE_SCHEMA);
    const LEAN_NOTE = `

=============================================================
RETRY - LEAVE OUT THE LONG PACK TEXT
=============================================================
This time do NOT return the ingredient declaration or the product claims - they are not in the output. Every other field exactly as above.`;

    // Token counts of two calls added together, so a retried item reports
    // what it really cost.
    function addUsage(a, b) {
      const out = {};
      Object.keys(Object.assign({}, a, b)).forEach(key => { out[key] = (Number(a && a[key]) || 0) + (Number(b && b[key]) || 0); });
      if (out.cost !== undefined) out.cost = parseFloat(out.cost.toFixed(6));
      return out;
    }

    // The row came from the shorter retry, so its ingredients and claims
    // are missing because of Gemini, not because the pack has none:
    // RAW_DATA_JSON.recitation_blocked (Gemini refused to copy them) or
    // RAW_DATA_JSON.output_truncated (the first answer ran out of tokens).
    function markLeanRetry(row, reason) {
      const raw = row.RAW_DATA_JSON ? JSON.parse(row.RAW_DATA_JSON) : {};
      raw[reason === 'recitation' ? 'recitation_blocked' : 'output_truncated'] = true;
      row.RAW_DATA_JSON = JSON.stringify(raw);
    }

    // -----------------------------------------------------------------
    // Gemini call
    // -----------------------------------------------------------------

    function readUsage(meta) {
      const m = meta || {};
      const inputTokens = m.promptTokenCount || 0;
      const outputTokens = m.candidatesTokenCount || 0;
      const thoughtsTokens = m.thoughtsTokenCount || 0;
      const cachedTokens = m.cachedContentTokenCount || 0;
      const totalTokens = m.totalTokenCount || 0;

      const today = new Date().toISOString().slice(0, 10);
      const rate = CONFIG.PRICES.filter(p => p.from <= today).pop() || CONFIG.PRICES[0];
      const cost =
        ((inputTokens - cachedTokens) / 1e6) * rate.input +
        (cachedTokens / 1e6) * rate.cachedInput +
        ((outputTokens + thoughtsTokens) / 1e6) * rate.output;

      console.log(`Tokens: ${totalTokens} (${cachedTokens} cached) | Cost: $${cost.toFixed(6)}`);
      return { inputTokens, outputTokens, thoughtsTokens, cachedTokens, totalTokens, cost: parseFloat(cost.toFixed(6)) };
    }

    // Structured output makes this a plain JSON.parse; the fallback only
    // matters if a response was cut off or wrapped anyway.
    function parseModelJson(text) {
      try {
        return JSON.parse(text);
      } catch (e) {
        const match = text.match(/\{[\s\S]*\}/) || text.match(/\[[\s\S]*\]/);
        if (!match) return null;
        try { return JSON.parse(match[0]); } catch (e2) { return null; }
      }
    }

    // A bare array is still accepted, so a fallback parse of a truncated
    // response degrades to tags-only instead of throwing.
    function splitResponse(parsed) {
      if (Array.isArray(parsed)) return { tags: parsed, packages: [] };
      if (!parsed || typeof parsed !== 'object') return { tags: [], packages: [] };
      const tags = Array.isArray(parsed.tags) ? parsed.tags : [];
      const packages = Array.isArray(parsed.packages) ? parsed.packages : [];
      return { tags, packages };
    }

    // One photo in, one array of tags out.
    async function extractProductInfo(link, apiKey, pinnedCountry, lean) {
      const image = await fetchImageWithRetry(convertGoogleDriveUrl(link));
      if (!image) {
        throw new Error('Failed to fetch the image');
      }

      const url = `https://generativelanguage.googleapis.com/v1beta/models/${CONFIG.MODEL}:generateContent?key=${apiKey}`;
      const payload = {
        contents: [{ parts: [{ text: buildPrompt(pinnedCountry) + (lean ? LEAN_NOTE : '') }, image] }],
        generationConfig: {
          temperature: CONFIG.TEMPERATURE,
          topK: 40,
          topP: 0.95,
          maxOutputTokens: CONFIG.MAX_OUTPUT_TOKENS,
          responseMimeType: 'application/json',
          responseSchema: lean ? LEAN_RESPONSE_SCHEMA : RESPONSE_SCHEMA
        }
      };
      if (CONFIG.MEDIA_RESOLUTION) payload.generationConfig.mediaResolution = CONFIG.MEDIA_RESOLUTION;

      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.error('Gemini API request failed:', response.status, errorText);
        throw new Error(`Gemini API Error (${response.status}): ${errorText}`);
      }

      const result = await response.json();
      const usage = readUsage(result.usageMetadata);

      const candidate = (result.candidates || [])[0];
      if (!candidate) {
        const blockReason = result.promptFeedback && result.promptFeedback.blockReason;
        throw new Error(blockReason ? `Gemini returned no candidates (blocked: ${blockReason})` : 'Gemini returned no candidates');
      }
      if (candidate.finishReason === 'RECITATION') {
        const error = new Error('Gemini stopped the answer: RECITATION (it matched text the model was trained on)');
        error.retryLean = true;
        error.leanReason = 'recitation';
        error.usage = usage;
        throw error;
      }
      if (candidate.finishReason && candidate.finishReason !== 'STOP') {
        console.warn(`Gemini finishReason: ${candidate.finishReason}`);
      }

      const text = ((candidate.content && candidate.content.parts) || [])
        .map(part => part.text || '')
        .join('');

      const parsed = parseModelJson(text);
      if (parsed === null) {
        // Say why: a cut-off answer ("MAX_TOKENS" - usually a list the model
        // kept repeating) gets the shorter retry, like RECITATION.
        const reason = candidate.finishReason || 'none';
        const error = new Error(`Could not parse JSON from model response (finishReason ${reason}, ${text.length} chars, ${usage.thoughtsTokens} thinking tokens): ${text.slice(0, 200)}${text.length > 400 ? ' ... ' + text.slice(-200) : ''}`);
        error.retryLean = reason === 'MAX_TOKENS';
        error.leanReason = 'max_tokens';
        error.usage = usage;
        throw error;
      }

      const split = splitResponse(parsed);
      return { labels: split.tags, packages: split.packages, usage };
    }

    // -----------------------------------------------------------------
    // Normalization - unchanged from the tested version
    // -----------------------------------------------------------------

    function isBlank(value) {
      return value === null || value === undefined || /^\s*(null|n\/a|-)?\s*$/i.test(String(value));
    }

    // Accepts what a tag prints, in any locale: "1.89", "1,89", "-.99",
    // "2,-", "1.234,56", "1 299 Ft", "89p". Returns a number or null.
    // A printed number -> a Number, with no cents conversion. A single
    // separator followed by 1-2 digits is the decimal point; followed by 3
    // it is a thousands separator ("2.038"), except after a bare 0
    // ("0,672"), which can only be a decimal, or when the caller says the
    // unit is a large one (see parseQuantity). "7.-" and "1.299,-" are
    // whole units, so any separator left in them is thousands.
    function parseAmount(value, threeDecimals) {
      if (isBlank(value)) return null;
      let s = String(value).trim();
      s = s.replace(/^[-–—]\s*(?=[.,]\d)/, '0');
      const wholeUnits = /[.,]\s*[-–—]+$/.test(s);
      s = s.replace(/[.,]\s*[-–—]+$/, '');
      s = s.replace(/[^\d.,]/g, '');
      if (!/\d/.test(s)) return null;

      const sep = Math.max(s.lastIndexOf('.'), s.lastIndexOf(','));
      const decimals = sep === -1 ? 0 : s.length - sep - 1;
      const intPart = sep === -1 ? s : s.slice(0, sep).replace(/[.,]/g, '');
      if (!wholeUnits && sep !== -1 && (decimals === 1 || decimals === 2 || (decimals === 3 && (threeDecimals || /^0*$/.test(intPart))))) {
        s = intPart + '.' + s.slice(sep + 1);
      } else {
        s = s.replace(/[.,]/g, '');
      }

      const n = Number(s);
      return isFinite(n) ? n : null;
    }

    // A value printed in cents: "67.2¢", "99 ct", "99p".
    function isCents(value) {
      return /\d\s*(¢|ct\.?|cents?|p)\s*$/i.test(String(isBlank(value) ? '' : value).trim());
    }

    // A price in main currency units: "67.2¢" -> 0.672, "99 ct" -> 0.99.
    function parsePrice(value) {
      const n = parseAmount(value);
      if (n === null) return null;
      return isCents(value) ? n / 100 : n;
    }

    function formatPrice(n) {
      return n === null ? '' : n.toFixed(2);
    }

    // "1.000" is a thousand, "0,75" three quarters, and in "2 x 200" the
    // component (200) is the size - the count belongs to the pack.
    // In a LARGE unit (kg, l, lb) three digits after the separator are
    // decimals: a weighed pack's "1,395 kg" is 1.395 kg, never 1395 kg,
    // while "1.000 g" stays a thousand grams. The unit is `uom`, or else
    // the word printed after the number ("2,800 kg").
    function parseQuantity(value, uom) {
      if (isBlank(value)) return null;
      let s = String(value).trim();
      const pack = s.match(/^\d+\s*[x×*]\s*(\d.*)$/i);
      if (pack) s = pack[1];
      const unit = isBlank(uom) ? (s.match(/\d\s*([a-z]+)\.?(?:\s|$)/i) || [])[1] : uom;
      const n = parseAmount(s, LARGE_UNITS.has(normalizeUom(unit)));
      return n !== null && n > 0 ? n : null;
    }

    function parseMultiple(value, hasPriceValue) {
      if (!hasPriceValue) return '';
      const n = Math.round(parseQuantity(value) || 1);
      return String(n < 1 ? 1 : n);
    }

    function normalizeUom(value) {
      if (isBlank(value)) return '';
      const raw = String(value).trim();
      const key = raw.toLowerCase().replace(/[\s.]/g, '');
      // Unknown units fall back to Title case, like Ea / Pk / Ct ("BTL" -> "Btl").
      return UOM_MAP[key] || titleCase(raw);
    }

    // Small words kept lower case inside a title (never as the first word).
    const MINOR_WORDS = new Set([
      // English
      'a', 'an', 'the', 'and', 'or', 'nor', 'but', 'of', 'in', 'on', 'at',
      'to', 'for', 'with', 'by', 'from', 'as', 'is', 'are', 'per', 'vs',
      // German
      'und', 'oder', 'mit', 'ohne', 'in', 'im', 'an', 'am', 'auf', 'aus',
      'bei', 'von', 'vom', 'zu', 'zum', 'zur', 'für', 'nach', 'über', 'unter',
      'der', 'die', 'das', 'den', 'dem', 'des', 'ein', 'eine', 'einer', 'je',
      // French, Dutch, Italian, Spanish - any market reaches this script
      'de', 'du', 'la', 'le', 'les', 'et', 'à', 'au', 'aux', 'sur',
      'met', 'van', 'het', 'een', 'en', 'op',
      'di', 'del', 'della', 'con', 'e', 'al', 'y', 'el', 'los', 'las', 'sin'
    ]);

    // Title case: every word starts with a capital and the rest is lower
    // case, except the small words above when they are not the first word
    // ("MOSER ROTH" -> "Moser Roth", "KARTOFFELN MIT SCHALE" -> "Kartoffeln
    // mit Schale"). A word starts after a space, - / ( & or +.
    function titleCase(value) {
      if (isBlank(value)) return '';
      const s = String(value).trim().replace(/\s+/g, ' ').toLowerCase();
      return s.replace(/(^|[\s\-\/(&+])(\p{L})(\p{L}*)/gu, (m, sep, ch, rest, offset) =>
        offset > 0 && sep === ' ' && MINOR_WORDS.has(ch + rest) ? m : sep + ch.toUpperCase() + rest);
    }

    // BRAND and DESCRIPTION casing comes from the model: it returns
    // brandDisplay / nameDisplay in Proper Case next to the verbatim
    // brand / name, and knows brand spellings code cannot ("Trader Joe's",
    // "ja!"). Its text is used as given. When it is missing, or still all
    // capitals, the verbatim text is title-cased here instead.
    function displayCase(shown, raw) {
      const s = isBlank(shown) ? '' : String(shown).trim().replace(/\s+/g, ' ');
      if (s && s !== s.toUpperCase()) return s;
      return titleCase(s || raw);
    }

    // Brand + name, without doubling a brand the name already starts with
    // ("BIO" + "Bio Paprika" -> "Bio Paprika").
    function buildDescription(brand, name) {
      if (!name) return brand;
      if (!brand) return name;
      return name.toLowerCase().startsWith(brand.toLowerCase()) ? name : `${brand} ${name}`;
    }

    // The printed code is split into groups on any separator, and the ONE
    // group that is a plausible article number is returned.
    //
    // "First group wins" does not work across retailers: ALDI prints
    // "631939|39" (article first, print week second) but Lidl prints
    // "36/0080987", where the 7-digit SECOND group is the article number.
    // Selecting by LENGTH handles both, and "554264|8|F0.5" as well.
    //
    // Two plausible groups means the code is ambiguous and nothing is
    // returned - the printed string still travels in RAW_DATA_JSON.
    // The digit groups of a printed code, in order. A group with a letter
    // in it is never repaired (B -> 8, O -> 0): a letter among the digits
    // means the model was not sure, and a repaired digit is a guess.
    function digitGroups(value) {
      if (isBlank(value)) return [];
      return String(value).trim().split(/[\s|¦\/\\,;:]+/)
        .map(part => (/[A-Za-z]/.test(part) ? '' : part.replace(/\D/g, '')))
        .filter(Boolean);
    }

    function normalizeSku(value) {
      if (isBlank(value)) return '';
      const groups = digitGroups(value)
        .filter(digits => digits.length >= CONFIG.SKU_MIN_DIGITS && digits.length <= CONFIG.SKU_MAX_DIGITS);

      if (groups.length === 0) {
        console.warn(`Discarding "${value}" as SKU - no group is the length of an article number`);
        return '';
      }
      if (groups.length > 1) {
        console.warn(`Discarding "${value}" as SKU - ${groups.length} groups could each be the article number`);
        return '';
      }
      return groups[0];
    }

    // Remainder without the percent operator (see PCT at the top).
    function mod(a, b) {
      return a - b * Math.floor(a / b);
    }

    function hasValidGtinCheckDigit(digits) {
      const body = digits.slice(0, -1);
      const check = Number(digits[digits.length - 1]);
      let sum = 0;
      for (let i = 0; i < body.length; i++) {
        sum += Number(body[i]) * (mod(body.length - i, 2) === 1 ? 3 : 1);
      }
      return mod(10 - mod(sum, 10), 10) === check;
    }

    // IFPS produce codes: 3000-4999, or the same with a leading 9 for
    // organic.
    function isPlu(digits) {
      return /^[34]\d{3}$/.test(digits) || /^9[34]\d{3}$/.test(digits);
    }

    // A value the tag itself labels "PLU" ("PLU541"). Retailers print
    // their own scale codes this way, often outside the IFPS range, so the
    // printed label - not the range - is what makes it a PLU.
    //
    // Returns { value, raw }. UPC only ever holds digits, so the value is
    // the bare code ("541"); the printed text ("PLU541") goes to
    // RAW_DATA_JSON.plu_raw, and upc_type "plu" is what tells a short
    // produce code apart from a bad barcode read.
    function labelledPlu(value) {
      const match = String(isBlank(value) ? '' : value).match(/PLU\D{0,3}(\d{1,5})(?!\d)/i);
      if (!match) return { value: '', raw: '' };
      return { value: match[1], raw: match[0].trim() };
    }

    // Returns { value, type }. UPC holds digits only, as printed - an 8-
    // or 12-digit barcode is not padded to 13. A barcode is either read
    // whole with a matching check digit or dropped: no rebuilding of
    // partial reads.
    function normalizeUpc(value) {
      const plu = labelledPlu(value);
      if (plu.value) return { value: plu.value, type: 'plu', raw: plu.raw };
      // Words and URLs never become a UPC, even when digits are buried in
      // them: "https://shop.example/p/4003786602259" is a link, not a scan.
      if (/[a-z]/i.test(String(isBlank(value) ? '' : value))) {
        console.warn(`Discarding "${value}" as UPC - it contains letters`);
        return { value: '', type: '' };
      }
      // A "?" is a digit the model could not read. Stripping it would leave
      // 12 digits that can pass the check digit as a different UPC-A.
      if (String(isBlank(value) ? '' : value).indexOf('?') !== -1) {
        console.log(`UPC withheld - "${value}" has unconfirmed digits`);
        return { value: '', type: '' };
      }
      const digits = String(isBlank(value) ? '' : value).replace(/\D/g, '');
      if (!digits) return { value: '', type: '' };
      if (isPlu(digits)) return { value: digits, type: 'plu' };
      if ([8, 12, 13].indexOf(digits.length) === -1 || !hasValidGtinCheckDigit(digits)) {
        console.warn(`Discarding "${digits}" as UPC - neither a valid barcode nor a PLU`);
        return { value: '', type: '' };
      }
      return { value: digits, type: 'gtin' };
    }

    // The barcode read off a PACKAGE in SECTION B - never the tag's UPC.
    // Kept exactly as printed, no padding, and only when it is a whole 8,
    // 12 or 13 digit barcode whose check digit holds. A "?" means a digit
    // was not read, so the whole number goes.
    function normalizePackageBarcode(value) {
      const text = String(isBlank(value) ? '' : value);
      if (text.indexOf('?') !== -1 || /[a-z]/i.test(text)) return '';
      const digits = text.replace(/\D/g, '');
      if (!digits) return '';
      if ([8, 12, 13].indexOf(digits.length) === -1 || !hasValidGtinCheckDigit(digits)) {
        console.warn(`Discarding package barcode "${value}" - not a whole barcode with a valid check digit`);
        return '';
      }
      return digits;
    }

    function normalizeCountry(value) {
      const code = String(value || '').trim().toUpperCase();
      if (code === 'UK') return 'GB';
      return /^[A-Z]{2}$/.test(code) ? code : '';
    }

    function resolveCurrency(rawCurrency, country) {
      const key = String(rawCurrency || '').trim().toLowerCase().replace(/\s+/g, '');
      if (key) {
        if (CURRENCY_SYMBOLS[key]) return CURRENCY_SYMBOLS[key];
        if (AMBIGUOUS_CURRENCY[key]) {
          if (AMBIGUOUS_CURRENCY[key].indexOf(country) !== -1) return COUNTRY_CURRENCY[country];
          console.warn(`Currency "${rawCurrency}" is ambiguous for country "${country || '?'}"`);
          return '';
        }
        if (/^[a-z]{3}$/.test(key)) return key.toUpperCase();
      }
      return COUNTRY_CURRENCY[country] || '';
    }

    // Does price / size reproduce the printed unit price? It holds on
    // every tag in the reference photos (1.59 / 100 g = 15.90/kg, promo
    // tags included), so a mismatch almost always means one of the
    // numbers was misread.
    // EVERY unit price gets a result - there is no "not checked":
    //   'valid'        - a price / size reproduces the printed unit price
    //   'inconsistent' - the comparison ran and nothing reproduces it
    //   'ambiguous'    - the comparison cannot run; `reason` says why
    //                    (no_size, no_price, no_basis, unit_price_unreadable,
    //                    unknown_unit, units_not_comparable)
    // Returns { result, reason }.
    // packCount is the n of a printed "n x m" multipack. itemSize holds the
    // COMPONENT, but the price and the unit price are for the whole pack,
    // so either reading is accepted.
    function checkUnitPrice(prices, size, uom, unitPrice, basis, packCount) {
      const ambiguous = reason => ({ result: 'ambiguous', reason });
      if (unitPrice === null) return ambiguous('unit_price_unreadable');
      if (prices.length === 0) return ambiguous('no_price');
      if (size === null) return ambiguous('no_size');
      const basisMatch = String(isBlank(basis) ? '' : basis).trim().match(/^(\d+(?:[.,]\d+)?)?\s*(.+)$/);
      if (!basisMatch) return ambiguous('no_basis');
      const basisQty = basisMatch[1] ? parseQuantity(basisMatch[1], basisMatch[2]) : 1;
      if (basisQty === null) return ambiguous('no_basis');
      const basisUom = normalizeUom(basisMatch[2]);
      let itemUnit = UOM_FACTOR[uom];
      let basisUnit = UOM_FACTOR[basisUom];
      if (!itemUnit || !basisUnit) return ambiguous('unknown_unit');
      // US tags price a liquid "per oz" against a size in "fl oz" (and the
      // reverse): compared ounce for ounce, the way the tag computed it.
      if (OUNCES.has(uom) && OUNCES.has(basisUom)) itemUnit = basisUnit = ['ounce', 1];
      if (itemUnit[0] !== basisUnit[0]) return ambiguous('units_not_comparable');

      const tolerance = Math.max(CONFIG.UNIT_PRICE_TOLERANCE_ABS, unitPrice * CONFIG.UNIT_PRICE_TOLERANCE_PCT);
      const sizes = packCount > 1 ? [size, size * packCount] : [size];
      const matches = prices.some(p => sizes.some(s => {
        const expected = (p.price / p.multiple) / (s * itemUnit[1]) * (basisQty * basisUnit[1]);
        return Math.abs(expected - unitPrice) <= tolerance;
      }));
      return { result: matches ? 'valid' : 'inconsistent', reason: '' };
    }

    // The items in a package, from the "pack_printed" extra: "6x120 ml",
    // "6er Pack", "6-Pack", "6pk", "pack of 6". 1 when there is none. The
    // number must sit against the pack word, so "400 g PK" is not a count.
    function packCountOf(label) {
      const extras = Array.isArray(label.extras) ? label.extras : [];
      const pack = extras.find(extra => extra && String(extra.key || '').toLowerCase() === 'pack_printed');
      const text = pack ? String(pack.value || '') : '';
      const match = text.match(/(\d+)\s*[x×*]\s*\d/i) ||
        text.match(/(\d+)\s*-?\s*(?:er\b|pack|pk\b)/i) ||
        text.match(/\bpack\s+of\s+(\d+)/i);
      const count = match ? Number(match[1]) : 1;
      return count > 1 ? count : 1;
    }

    // -----------------------------------------------------------------
    // Size rules (CM-2099, agreed with Brett 2026-11)
    //   - the shelf label is the source of the size
    //   - sold by weight: 1 kg at the label's unit price
    //   - "18x2er Packung": 2 Ct x 18
    // -----------------------------------------------------------------

    // The value of one extra ("pack_printed", "size_variants"), '' when absent.
    function extraOf(label, key) {
      const extras = Array.isArray(label && label.extras) ? label.extras : [];
      const hit = extras.find(extra => extra && String(extra.key || '').trim().toLowerCase() === key && !isBlank(extra.value));
      return hit ? String(hit.value).trim() : '';
    }

    // A unit-price basis ("1 kg", "kg", "100 g") as { size, uom }, or null.
    function parseBasis(basis) {
      const m = String(isBlank(basis) ? '' : basis).trim().match(/^(\d+(?:[.,]\d+)?)?\s*(.+)$/);
      if (!m) return null;
      const uom = normalizeUom(m[2]);
      const size = m[1] ? parseQuantity(m[1], m[2]) : 1;
      if (size === null || !(size > 0) || !UOM_FACTOR[uom]) return null;
      return { size, uom };
    }

    // SOLD BY WEIGHT: the price depends on the weight of each pack ("Preis
    // siehe Packung", "ca. 2,3 kg Packung", "z.B. 500 g für 3.29"). The
    // row is 1 kg (1 l; 1 lb on a US tag) at the label's unit price,
    // never the weight of the one pack photographed, which differs from
    // pack to pack. Returns { size: 1, uom, price } or null.
    function variableWeightOf(label) {
      if (!label) return null;
      const flagged = /^(true|yes|1)$/i.test(extraOf(label, 'variable_weight')) ||
        !!extraOf(label, 'example_weight') || !!extraOf(label, 'price_on_pack');
      if (!flagged) return null;
      const info = readUnitPrice(label);
      const unitPrice = info && info.effective !== undefined ? info.effective : parsePrice(label.unitPrice);
      const basis = parseBasis(label.unitPriceBasis);
      if (unitPrice === null || !basis) return null;
      const family = UOM_FACTOR[basis.uom][0];
      if (family !== 'mass' && family !== 'volume') return null;
      const imperial = ['oz', 'lb', 'fl oz', 'pt', 'qt', 'gal'].indexOf(basis.uom) !== -1;
      const uom = family === 'mass' ? (imperial ? 'lb' : 'kg') : (imperial ? basis.uom : 'l');
      const price = unitPrice * UOM_FACTOR[uom][1] / (basis.size * UOM_FACTOR[basis.uom][1]);
      return { size: 1, uom, price: Number(price.toFixed(2)) };
    }

    // A count-only multipack ("18x2er Packung": 18 packs of 2) as
    // { size: 2, uom: 'Ct', count: 18 }, or null. Used only when the label
    // prints no net quantity.
    function countOnlyOf(label) {
      const m = extraOf(label, 'pack_printed').match(/(\d+)\s*[x×*]\s*(\d+)\s*-?\s*er\b/i);
      if (!m) return null;
      const count = Number(m[1]);
      const size = Number(m[2]);
      return count >= 1 && size >= 1 ? { size, uom: 'Ct', count } : null;
    }

    // -----------------------------------------------------------------
    // Packaging: normalization and binding
    //
    // Everything below touches ONLY the packages array. It never reads a
    // tag field except in checkBind(), which compares the two on purpose.
    // -----------------------------------------------------------------

    // The ingredient declaration split into its top-level ingredients, in
    // printed order: at a comma or semicolon outside brackets, never inside
    // a decimal ("12,5 percent"). Done here, not by the model, so the declaration
    // is copied only once - long copied text is what trips Gemini's
    // RECITATION stop.
    function splitIngredients(text) {
      if (isBlank(text)) return [];
      const s = String(text);
      const out = [];
      let depth = 0;
      let start = 0;
      for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (ch === '(' || ch === '[') depth++;
        else if ((ch === ')' || ch === ']') && depth > 0) depth--;
        else if ((ch === ',' || ch === ';') && depth === 0 &&
          !(ch === ',' && /\d/.test(s[i - 1] || '') && /\d/.test(s[i + 1] || ''))) {
          out.push(s.slice(start, i));
          start = i + 1;
        }
      }
      out.push(s.slice(start));
      return out.map(part => part.trim().replace(/\.$/, '').trim()).filter(part => part);
    }

    // A region of the photo as Gemini returns it: [ymin, xmin, ymax, xmax],
    // each 0-1000 relative to the image height and width (multiply by the
    // image size for pixels). Approximate - good enough to point a reviewer
    // at the right tag, not pixel-precise. Anything malformed -> null.
    function normalizeBox(value) {
      if (!Array.isArray(value) || value.length !== 4) return null;
      const box = value.map(Number);
      if (!box.every(n => isFinite(n) && n >= 0 && n <= 1000)) return null;
      const [ymin, xmin, ymax, xmax] = box.map(Math.round);
      return ymin < ymax && xmin < xmax ? [ymin, xmin, ymax, xmax] : null;
    }

    // The product's own name says organic: "Bio-Joghurt", "Organic Black
    // Beans", "Öko Tomaten". Whole words only, so "Biotin" does not count.
    const ORGANIC_NAME = /(?<!\p{L})(bio|organic|organique|biologique|biologico|biológico|ecologico|ecológico|ökologisch|öko)(?!\p{L})/iu;
    // A claim that is an organic certification seal, not an ingredient
    // note: "USDA ORGANIC", "EU-Bio", "Bio-Siegel", "Demeter", "BIO".
    const ORGANIC_SEAL_CLAIM = /(?<!\p{L})(usda|certified|eu|zertifiziert\p{L}*)[\s-]*(organic|bio)(?!\p{L})|bio[\s-]?siegel|(?<!\p{L})(demeter|bioland|naturland)(?!\p{L})|agriculture biologique|^\s*(bio|organic)\s*$/iu;

    function cleanText(value, maxChars) {
      if (isBlank(value)) return null;
      const s = String(value).replace(/\s+/g, ' ').trim();
      if (!s) return null;
      return maxChars && s.length > maxChars ? s.slice(0, maxChars) : s;
    }

    function cleanTextList(value, maxItems, maxChars) {
      if (!Array.isArray(value)) return [];
      const out = [];
      for (const entry of value) {
        if (out.length >= maxItems) break;
        const text = cleanText(entry, maxChars);
        if (text) out.push(text);
      }
      return out;
    }

    // "400 g", "3 x 90 ml", "2 x 200 ml = 400 ml", "0,5 l" -> grams / ml /
    // pieces, for checkBind. Returns { dimension, amount } or null. A
    // "= total" wins over the multiplier before it; otherwise the factors
    // of an "n x m" are multiplied out.
    function parseNetContent(value) {
      if (isBlank(value)) return null;
      const text = String(value).toLowerCase().replace(/\s+/g, ' ').trim();

      const afterEquals = text.split('=').pop();
      const candidates = afterEquals !== text ? [afterEquals, text] : [text];

      for (const candidate of candidates) {
        const unitMatch = candidate.match(/(\d[\d.,]*)\s*(mg|kg|g|ml|cl|dl|l|oz|lb|st(?:ü|ue)?ck|stk|ea|pcs?)\b/);
        if (!unitMatch) continue;
        const factor = UOM_FACTOR[normalizeUom(unitMatch[2])];
        if (!factor) continue;

        const qty = parseQuantity(unitMatch[1], unitMatch[2]);
        if (qty === null) continue;

        // Multiply any "3 x" sitting in front of the number.
        let multiplier = 1;
        const head = candidate.slice(0, unitMatch.index);
        const multMatches = head.match(/(\d+)\s*(?:x|\*|×)\s*$/);
        if (multMatches) multiplier = Number(multMatches[1]) || 1;

        return { dimension: factor[0], amount: qty * factor[1] * multiplier };
      }
      return null;
    }

    // Loose containment either way, after case-folding and stripping
    // punctuation - "Chicken Stripes" vs "JACK'S FARM Chicken Stripes".
    function textsAgree(a, b) {
      const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9äöüß]+/g, ' ').trim();
      const x = norm(a);
      const y = norm(b);
      if (!x || !y) return false;
      return x === y || x.indexOf(y) !== -1 || y.indexOf(x) !== -1;
    }

    // The code's own opinion on a bind the model called "high". Returns
    // 'confirmed' (something printed corroborates it), 'unconfirmed'
    // (nothing to compare - accepted, since the model saw the fixture and
    // we did not) or 'contradicted' (a printed value disagrees - refused).
    //
    // Deliberately asymmetric: agreement is weak evidence, disagreement is
    // strong. A pack reading 400 g under a tag reading 250 g is not that
    // tag's pack, whatever the geometry looked like.
    function checkBind(pkg, label) {
      let corroborated = false;

      const packSize = parseNetContent(pkg.netContent);
      const tagSize = parseQuantity(label.itemSize, label.itemUom);
      const tagUnit = UOM_FACTOR[normalizeUom(label.itemUom)];
      if (packSize && tagSize !== null && tagUnit && tagUnit[0] === packSize.dimension) {
        const tagAmount = tagSize * tagUnit[1];
        const tolerance = Math.max(tagAmount * CONFIG.BIND_SIZE_TOLERANCE_PCT, 0.001);
        if (Math.abs(tagAmount - packSize.amount) <= tolerance) corroborated = true;
        else return 'contradicted';
      }

      // A NAME match confirms; a mismatch does NOT refuse, because the tag
      // prints a retailer description and the pack a marketing name, and
      // those legitimately differ ("Stieleis" vs "SALTED PECAN CARAMEL").
      // Only the net content is trusted to refuse.
      if (textsAgree(pkg.nameOnPack, label.name)) corroborated = true;

      // A BRAND match is deliberately NOT corroboration on its own. A
      // shelf of nine MOSER ROTH bars all match on brand, so it
      // distinguishes nothing - and it was what certified a whole set of
      // mis-shifted bindings as "confirmed".

      return corroborated ? 'confirmed' : 'unconfirmed';
    }

    // Model record -> the snake_case object that goes in the cell, or null
    // when nothing survived. Absent sections are omitted entirely rather
    // than written as null, to keep the cell small.
    function normalizePackaging(pkg) {
      if (!pkg || typeof pkg !== 'object') return null;
      const out = {};

      const name = cleanText(pkg.nameOnPack, CONFIG.PACKAGING_MAX_LIST_ITEM_CHARS);
      const brand = cleanText(pkg.brandOnPack, CONFIG.PACKAGING_MAX_LIST_ITEM_CHARS);
      const net = cleanText(pkg.netContent, CONFIG.PACKAGING_MAX_LIST_ITEM_CHARS);
      if (name) out.name_on_pack = name;
      if (brand) out.brand_on_pack = brand;
      if (net) out.net_content = net;
      const box = normalizeBox(pkg.box2d);
      if (box) out.box_2d = box;
      const barcode = normalizePackageBarcode(pkg.barcode);
      if (barcode) out.package_barcode = barcode;
      // Origin and organic code as printed on the pack. buildRawJson lifts
      // them to the top level when the tag has none of its own.
      const originOnPack = cleanText(pkg.originOnPack, CONFIG.PACKAGING_MAX_LIST_ITEM_CHARS);
      if (originOnPack) out.origin_on_pack = originOnPack;
      const organicCodeOnPack = cleanText(pkg.organicCodeOnPack, CONFIG.PACKAGING_MAX_LIST_ITEM_CHARS);
      if (organicCodeOnPack) out.organic_code_on_pack = organicCodeOnPack;
      // The pack sells the whole product as organic (CM-2422, CM-2423): a
      // seal, or the name says so. A control code alone does not count -
      // it is printed whenever a single ingredient is organic.
      const claimsRead = cleanTextList(pkg.productClaims, CONFIG.PACKAGING_MAX_CLAIMS, CONFIG.PACKAGING_MAX_LIST_ITEM_CHARS);
      if (pkg.organicSeal === true || ORGANIC_NAME.test(name || '') || claimsRead.some(claim => ORGANIC_SEAL_CLAIM.test(claim))) {
        out.organic_on_pack = true;
      }

      const src = pkg.ingredients && typeof pkg.ingredients === 'object' ? pkg.ingredients : {};
      const ingredients = {};
      const rawText = cleanText(src.rawText, CONFIG.PACKAGING_MAX_INGREDIENT_CHARS);
      if (rawText) ingredients.raw_text = rawText;

      const parsed = cleanTextList(splitIngredients(rawText), CONFIG.PACKAGING_MAX_PARSED_ITEMS, CONFIG.PACKAGING_MAX_LIST_ITEM_CHARS);
      if (parsed.length) ingredients.parsed_list = parsed;
      // isPartial only means something next to an actual declaration.
      if (rawText && typeof src.isPartial === 'boolean') ingredients.is_partial = src.isPartial;

      const actives = Array.isArray(src.activeIngredients) ? src.activeIngredients : [];
      const activeOut = [];
      for (const active of actives) {
        if (activeOut.length >= CONFIG.PACKAGING_MAX_PARSED_ITEMS) break;
        if (!active || typeof active !== 'object') continue;
        const activeName = cleanText(active.name, CONFIG.PACKAGING_MAX_LIST_ITEM_CHARS);
        if (!activeName) continue;
        const entry = { name: activeName };
        const strength = cleanText(active.strength, CONFIG.PACKAGING_MAX_LIST_ITEM_CHARS);
        const purpose = cleanText(active.purpose, CONFIG.PACKAGING_MAX_LIST_ITEM_CHARS);
        if (strength) entry.strength = strength;
        if (purpose) entry.purpose = purpose;
        activeOut.push(entry);
      }
      if (activeOut.length) ingredients.active_ingredients = activeOut;

      const contains = cleanTextList(src.allergensContains, CONFIG.PACKAGING_MAX_PARSED_ITEMS, CONFIG.PACKAGING_MAX_LIST_ITEM_CHARS);
      const mayContain = cleanTextList(src.allergensMayContain, CONFIG.PACKAGING_MAX_PARSED_ITEMS, CONFIG.PACKAGING_MAX_LIST_ITEM_CHARS);
      if (contains.length) ingredients.allergens_contains = contains;
      if (mayContain.length) ingredients.allergens_may_contain = mayContain;

      if (Object.keys(ingredients).length) out.ingredients = ingredients;

      const nf = pkg.nutritionFacts && typeof pkg.nutritionFacts === 'object' ? pkg.nutritionFacts : null;
      if (nf) {
        const nutrition = {};
        const servings = cleanText(nf.servingsPerContainer, CONFIG.PACKAGING_MAX_LIST_ITEM_CHARS);
        const servingSize = cleanText(nf.servingSize, CONFIG.PACKAGING_MAX_LIST_ITEM_CHARS);
        const basis = cleanText(nf.basis, CONFIG.PACKAGING_MAX_LIST_ITEM_CHARS);
        if (servings) nutrition.servings_per_container = servings;
        if (servingSize) nutrition.serving_size = servingSize;
        if (basis) nutrition.basis = basis;

        const rows = Array.isArray(nf.nutrients) ? nf.nutrients : [];
        const nutrients = [];
        for (const row of rows) {
          if (nutrients.length >= CONFIG.PACKAGING_MAX_NUTRIENTS) break;
          if (!row || typeof row !== 'object') continue;
          const rowName = cleanText(row.name, CONFIG.PACKAGING_MAX_LIST_ITEM_CHARS);
          const amount = cleanText(row.amount, CONFIG.PACKAGING_MAX_LIST_ITEM_CHARS);
          if (!rowName || amount === null) continue;
          const entry = { name: rowName, amount: amount };
          const unit = cleanText(row.unit, 20);
          if (unit) entry.unit = unit;
          const dv = Number(row.dailyValuePercent);
          if (row.dailyValuePercent !== null && row.dailyValuePercent !== undefined && isFinite(dv)) {
            entry.daily_value_percent = dv;
          }
          nutrients.push(entry);
        }
        if (nutrients.length) nutrition.nutrients = nutrients;
        // A panel with no readable rows carries no information.
        if (nutrients.length) out.nutrition_facts = nutrition;
      }

      const claims = cleanTextList(pkg.productClaims, CONFIG.PACKAGING_MAX_CLAIMS, CONFIG.PACKAGING_MAX_LIST_ITEM_CHARS);
      if (claims.length) out.product_claims = claims;

      const scores = Array.isArray(pkg.healthScores) ? pkg.healthScores : [];
      const scoreOut = [];
      for (const score of scores) {
        if (scoreOut.length >= CONFIG.PACKAGING_MAX_SCORES) break;
        if (!score || typeof score !== 'object') continue;
        const system = cleanText(score.systemName, CONFIG.PACKAGING_MAX_LIST_ITEM_CHARS);
        const value = cleanText(score.scoreValue, CONFIG.PACKAGING_MAX_LIST_ITEM_CHARS);
        // A system with no value, or a value with no system, says nothing.
        if (!system || !value) continue;
        const entry = { system_name: system, score_value: value };
        const scaleMax = cleanText(score.scaleMax, 20);
        const details = cleanText(score.details, CONFIG.PACKAGING_MAX_LIST_ITEM_CHARS);
        if (scaleMax) entry.scale_max = scaleMax;
        if (details) entry.details = details;
        scoreOut.push(entry);
      }
      if (scoreOut.length) out.health_scores = scoreOut;

      const lang = cleanText(pkg.languageCode, 8);
      if (lang && /^[a-z]{2}$/i.test(lang)) out.language_code = lang.toLowerCase();

      // languageCode alone is not panel evidence - it names the language
      // of text that did not survive normalization.
      const keys = Object.keys(out).filter(k => k !== 'language_code' && k !== 'box_2d');
      return keys.length ? out : null;
    }

    // The prompt asks for a 1-based tagIndex. Production responses have
    // come back 0-based, which silently shifted every package onto the tag
    // before the right one - the worst kind of wrong, because the row
    // still looks complete. So the base is decided ONCE for the whole
    // array from its own range rather than trusted per package: an index
    // of 0 can only be 0-based, and an index equal to the tag count can
    // only be 1-based. Seeing both means the array is internally
    // inconsistent, and nothing is bound rather than half of it wrongly.
    function tagIndexBase(packages, labelCount) {
      let sawZero = false;
      let sawCount = false;
      for (const pkg of packages) {
        const n = Math.round(Number(pkg && pkg.tagIndex));
        if (!isFinite(n)) continue;
        if (n === 0) sawZero = true;
        if (n === labelCount) sawCount = true;
      }
      if (sawZero && sawCount) {
        console.warn('tagIndex spans both 0 and the tag count - the base is ambiguous, so no packaging is bound');
        return null;
      }
      if (sawZero) {
        console.warn('tagIndex came back 0-based - shifting it onto the tag array');
        return 0;
      }
      return 1;
    }

    // packages -> Map(position -> record). Strict by construction: a
    // package is kept only if it names one tag, clears the confidence bar,
    // survives normalization and is not contradicted by that tag's own
    // printed values. At most one per tag; a second claimant is dropped,
    // never merged.
    function bindPackages(packages, labels) {
      const bound = new Map();
      if (!CONFIG.PACKAGING_ENABLED || !Array.isArray(packages)) return bound;

      const accepted = CONFIG.PACKAGING_REQUIRE_HIGH_CONFIDENCE
        ? ['high']
        : ['high', 'medium'];

      const base = tagIndexBase(packages, labels.length);
      if (base === null) return bound;

      for (const pkg of packages) {
        if (!pkg || typeof pkg !== 'object') continue;

        const confidence = String(pkg.bindConfidence || '').trim().toLowerCase();
        if (accepted.indexOf(confidence) === -1) {
          console.log(`Packaging dropped - bind confidence "${pkg.bindConfidence || 'none'}" for "${pkg.nameOnPack || 'unnamed pack'}"`);
          continue;
        }

        const index = Math.round(Number(pkg.tagIndex));
        const at = index - base;
        if (!isFinite(index) || at < 0 || at >= labels.length) {
          console.warn(`Packaging dropped - tagIndex ${pkg.tagIndex} is not one of the ${labels.length} tag(s)`);
          continue;
        }

        const label = labels[at];
        const verdict = checkBind(pkg, label);
        if (verdict === 'contradicted') {
          console.warn(`Packaging dropped - pack "${pkg.netContent}" contradicts tag "${label.itemSize}${label.itemUom}" on "${label.name}"`);
          continue;
        }

        const record = normalizePackaging(pkg);
        if (!record) {
          console.log(`Packaging dropped - nothing readable on "${pkg.nameOnPack || 'unnamed pack'}"`);
          continue;
        }

        if (bound.has(at)) {
          console.warn(`Packaging dropped - tag ${index} already has a package bound to it`);
          continue;
        }

        record.bind_confidence = confidence;
        record.bind_check = verdict;
        const basis = cleanText(pkg.bindBasis, CONFIG.PACKAGING_MAX_LIST_ITEM_CHARS);
        if (basis) record.bind_basis = basis;

        bound.set(at, record);
      }

      return bound;
    }

    // The article number the row ships, from the token the model says it
    // read character by character.
    //
    // The prompt asks for BOTH "productIdPrinted" ("36/0080987") and the
    // cleaned "productId" ("0080987"). Two fields derived from one reading
    // must agree, so this refuses the pair when they do not: on the ALDI
    // photo that prompted the rewrite the model returned digits that were simply
    // not the ones on the tag, and nothing in the response contradicted
    // them. A cleaned value that does not appear in its own printed token
    // is the one form of that error the code CAN see.
    //
    // A response with no printed token falls back to the old behaviour, so
    // an older or truncated response still produces what it always did.
    function resolveSku(label) {
      const printed = cleanText(label.productIdPrinted, CONFIG.RAW_MAX_VALUE_CHARS);
      if (!printed) {
        if (isBlank(label.productId)) return '';
        // Worth a line in the log either way: the prompt asks for the token
        // whenever the digits resolved, so its absence next to a filled
        // productId means the model did not follow the procedure.
        if (CONFIG.SKU_REQUIRE_PRINTED_TOKEN) {
          console.warn(`Dropping SKU "${label.productId}" - no printed token was reported for it`);
          return '';
        }
        console.warn(`SKU "${label.productId}" has no printed token behind it - keeping it, but it was not transcribed as asked`);
        return normalizeSku(label.productId);
      }

      // A "?" marks a digit the model could not confirm. Checked before
      // normalizeSku, which would otherwise strip it and - with the 4-8
      // digit range - ship the shortened number.
      if (printed.indexOf('?') !== -1) {
        console.log(`SKU withheld - "${printed}" has unconfirmed digits`);
        return '';
      }

      const sku = normalizeSku(printed);
      if (!sku) return '';

      // The second, right-to-left reading must agree digit for digit. The
      // reversed string counts too: the model sometimes WRITES the second
      // reading right to left. A response without the field is not held
      // to it.
      const check = cleanText(label.productIdCheck, CONFIG.RAW_MAX_VALUE_CHARS);
      if (check) {
        if (check.indexOf('?') !== -1) {
          console.log(`SKU withheld - second reading "${check}" has unconfirmed digits`);
          return '';
        }
        const checkSku = normalizeSku(check);
        const reversed = check.replace(/\D/g, '').split('').reverse().join('');
        if (checkSku !== sku && reversed !== sku) {
          console.warn(`Dropping SKU - first reading "${sku}", second reading "${check}"`);
          return '';
        }
      }

      // The cleaned field is advisory: the token is the evidence. They
      // disagreeing means one of the two was not read off the tag.
      const claimed = normalizeSku(label.productId);
      if (claimed && claimed !== sku) {
        console.warn(`Dropping SKU - the model read "${printed}" but reported "${label.productId}"`);
        return '';
      }
      return sku;
    }

    // An article number read cleanly but in a length the SKU column does
    // not take (a new tag format, say). Held to the same evidence as
    // resolveSku - one digit group, no "?", and a second reading that
    // agrees - and to one more: the second reading is required, not
    // optional. Returned for RAW_DATA_JSON only, never for SKU.
    function nonstandardArticleNumber(label) {
      if (!CONFIG.SKU_NONSTANDARD_TO_RAW) return '';
      const printed = cleanText(label.productIdPrinted, CONFIG.RAW_MAX_VALUE_CHARS);
      if (!printed || printed.indexOf('?') !== -1) return '';
      const groups = digitGroups(printed);
      if (groups.length !== 1) return '';
      const digits = groups[0];
      // The standard length is resolveSku's job, wherever it ended up.
      if (digits.length >= CONFIG.SKU_MIN_DIGITS && digits.length <= CONFIG.SKU_MAX_DIGITS) return '';
      if (digits.length < CONFIG.SKU_NONSTANDARD_MIN_DIGITS || digits.length > CONFIG.SKU_NONSTANDARD_MAX_DIGITS) return '';

      const check = cleanText(label.productIdCheck, CONFIG.RAW_MAX_VALUE_CHARS);
      if (!check || check.indexOf('?') !== -1) return '';
      const checkDigits = digitGroups(check).join('');
      if (checkDigits !== digits && checkDigits.split('').reverse().join('') !== digits) return '';

      const claimed = digitGroups(label.productId).join('');
      if (claimed && claimed !== digits) return '';
      // A barcode number filed in the wrong field is not an article number.
      if (digitGroups(label.upc).join('') === digits) return '';

      console.log(`Article number "${digits}" is ${digits.length} digits, outside ${CONFIG.SKU_MIN_DIGITS}-${CONFIG.SKU_MAX_DIGITS} - kept in RAW_DATA_JSON, not shipped as SKU`);
      return digits;
    }

    // -----------------------------------------------------------------
    // RAW_DATA_JSON
    // -----------------------------------------------------------------

    // "high" | "medium" | "low", or '' for anything else.
    function normalizeConfidence(value) {
      const level = String(value === null || value === undefined ? '' : value).trim().toLowerCase();
      return ['high', 'medium', 'low'].indexOf(level) === -1 ? '' : level;
    }

    // The four groups the prompt asks for, in a fixed order so the cell
    // reads the same on every row. Groups the model left off are omitted
    // rather than guessed at.
    function buildConfidence(value) {
      if (!value || typeof value !== 'object') return null;
      const out = {};
      ['description', 'price', 'size', 'identifiers'].forEach(group => {
        const level = normalizeConfidence(value[group]);
        if (level) out[group] = level;
      });
      return Object.keys(out).length > 0 ? out : null;
    }

    // Price tokens exactly as printed. Deliberately NOT parsed: the point
    // is to preserve what was on the tag so a reviewer can catch a misread,
    // which a cleaned-up number would hide. The prompt keeps identifiers
    // out of this list - an article number echoed here only ever confirmed
    // whatever productId already said.
    function buildPriceStrings(value) {
      if (!Array.isArray(value)) return null;
      const out = [];
      for (const entry of value) {
        if (out.length >= CONFIG.RAW_MAX_PRICE_STRINGS) break;
        if (isBlank(entry)) continue;
        const text = String(entry).replace(/\s+/g, ' ').trim().slice(0, CONFIG.RAW_MAX_PRICE_STRING_CHARS);
        if (text && out.indexOf(text) === -1) out.push(text);
      }
      return out.length > 0 ? out : null;
    }

    // The currency unit a printed price NAMES - '' when it names none. A
    // bare "15.90" is not guessed into euros or cents.
    function currencyUnitOf(text) {
      const t = String(isBlank(text) ? '' : text);
      if (/¢|\d\s*ct\b|\bcents?\b/i.test(t)) return 'cent';
      if (/€|\bEUR\b/i.test(t)) return 'euro';
      if (/\$|\bUSD\b/i.test(t)) return 'dollar';
      if (/£|\bGBP\b|\bCHF\b|\bS?Fr\./i.test(t)) return 'other';
      return '';
    }

    // The unit price as the tag prints it, plus what the check needs:
    //   printed    the token off the tag, untidied ("67.2¢/oz")
    //   amount     the number in the unit printed (67.2 for "67.2¢")
    //   effective  amount in main currency units (0.672) - ONLY when the
    //              currency unit is printed, and only when the amount can
    //              be found in the printed text, so a number the model
    //              already converted is not converted twice.
    function readUnitPrice(label) {
      const printed = cleanText(label.unitPriceText, CONFIG.RAW_MAX_VALUE_CHARS);
      const amount = parseAmount(label.unitPrice);
      if (amount === null && !printed) return null;

      const out = { printed, amount };
      const currency = currencyUnitOf(`${printed} ${isBlank(label.unitPrice) ? '' : label.unitPrice}`);
      const amountDigits = String(isBlank(label.unitPrice) ? '' : label.unitPrice).replace(/\D/g, '');
      const inPrinted = !printed || printed.replace(/\D/g, '').indexOf(amountDigits) !== -1;
      if (amount !== null && currency && inPrinted) {
        out.effective = Number((currency === 'cent' ? amount / 100 : amount).toFixed(4));
      }
      return out;
    }

    // upc_type tells downstream whether the UPC column holds a PLU or a
    // GTIN.
    // -----------------------------------------------------------------
    // Country of origin
    //
    // The printed origin ("Italien", "Spanien / Marokko", "s. Etikett") is
    // mapped to ISO 3166-1 alpha-2 by THIS TABLE, never by the model.
    // value is set only when exactly one country is recognised; printed
    // always keeps the text. Text naming no country in the table
    // ("s. Etikett", "EU") gives no country_of_origin - the tag's verbatim
    // line is still in the "origin" extra.
    // Names: lowercase, accents stripped, ß -> ss, words joined by a single
    // space. One name per array entry, so multi-word names stay whole.
    // -----------------------------------------------------------------
    const ORIGIN_NAMES = {
      DE: ['deutschland', 'germany', 'allemagne', 'germania', 'alemania', 'duitsland', 'niemcy', 'nemecko', 'nemetorszag'],
      AT: ['osterreich', 'oesterreich', 'austria', 'autriche', 'oostenrijk'],
      CH: ['schweiz', 'switzerland', 'suisse', 'svizzera', 'suiza', 'zwitserland'],
      NL: ['niederlande', 'holland', 'netherlands', 'pays bas', 'paesi bassi', 'paises bajos', 'nederland', 'holandia'],
      BE: ['belgien', 'belgium', 'belgique', 'belgio', 'belgica', 'belgie'],
      LU: ['luxemburg', 'luxembourg', 'lussemburgo'],
      FR: ['frankreich', 'france', 'francia', 'frankrijk', 'francja'],
      IT: ['italien', 'italy', 'italie', 'italia', 'wlochy'],
      ES: ['spanien', 'spain', 'espagne', 'spagna', 'espana', 'spanje', 'hiszpania'],
      PT: ['portugal', 'portogallo', 'portugalia'],
      GR: ['griechenland', 'greece', 'grece', 'grecia', 'griekenland', 'grecja'],
      CY: ['zypern', 'cyprus', 'chypre', 'cipro', 'chipre'],
      MT: ['malta', 'malte'],
      IE: ['irland', 'ireland', 'irlande', 'irlanda', 'ierland'],
      GB: ['grossbritannien', 'vereinigtes konigreich', 'vereinigtes koenigreich', 'united kingdom', 'great britain',
        'england', 'schottland', 'scotland', 'wales', 'nordirland', 'northern ireland', 'royaume uni', 'regno unito', 'reino unido'],
      DK: ['danemark', 'daenemark', 'denmark', 'danimarca', 'dinamarca', 'denemarken', 'dania'],
      SE: ['schweden', 'sweden', 'suede', 'svezia', 'suecia', 'zweden', 'szwecja'],
      NO: ['norwegen', 'norway', 'norvege', 'norvegia', 'noruega', 'noorwegen', 'norwegia'],
      FI: ['finnland', 'finland', 'finlande', 'finlandia'],
      IS: ['island', 'iceland', 'islande', 'islanda', 'islandia', 'ijsland'],
      PL: ['polen', 'poland', 'pologne', 'polonia', 'polska'],
      CZ: ['tschechien', 'tschechische republik', 'czech republic', 'czechia', 'republique tcheque', 'repubblica ceca',
        'chequia', 'tsjechie', 'czechy'],
      SK: ['slowakei', 'slovakia', 'slovaquie', 'slovacchia', 'eslovaquia', 'slowakije', 'slowacja'],
      HU: ['ungarn', 'hungary', 'hongrie', 'ungheria', 'hungria', 'hongarije', 'wegry'],
      SI: ['slowenien', 'slovenia', 'slovenie', 'eslovenia'],
      HR: ['kroatien', 'croatia', 'croatie', 'croazia', 'croacia', 'kroatie', 'chorwacja'],
      RS: ['serbien', 'serbia', 'serbie'],
      RO: ['rumanien', 'rumaenien', 'romania', 'roumanie', 'rumania', 'roemenie', 'rumunia'],
      BG: ['bulgarien', 'bulgaria', 'bulgarie', 'bulgarije'],
      LT: ['litauen', 'lithuania', 'lituanie', 'lituania', 'litouwen', 'litwa'],
      LV: ['lettland', 'latvia', 'lettonie', 'lettonia', 'letonia', 'letland', 'lotwa'],
      EE: ['estland', 'estonia', 'estonie'],
      UA: ['ukraine', 'ucraina', 'ucrania', 'oekraine', 'ukraina'],
      MD: ['moldau', 'moldawien', 'moldova'],
      TR: ['turkei', 'tuerkei', 'turkey', 'turquie', 'turchia', 'turquia', 'turkije', 'turcja', 'turkiye'],
      IL: ['israel', 'israele'],
      EG: ['agypten', 'aegypten', 'egypt', 'egypte', 'egitto', 'egipto', 'egipt'],
      MA: ['marokko', 'morocco', 'maroc', 'marocco', 'marruecos', 'maroko'],
      TN: ['tunesien', 'tunisia', 'tunisie', 'tunez'],
      ZA: ['sudafrika', 'suedafrika', 'south africa', 'afrique du sud', 'zuid afrika'],
      KE: ['kenia', 'kenya'],
      SN: ['senegal'],
      CI: ['elfenbeinkuste', 'elfenbeinkueste', 'ivory coast', 'cote d ivoire', 'costa d avorio', 'costa de marfil'],
      GH: ['ghana'],
      US: ['usa', 'vereinigte staaten', 'united states', 'etats unis', 'stati uniti', 'estados unidos', 'verenigde staten'],
      CA: ['kanada', 'canada'],
      MX: ['mexiko', 'mexico', 'mexique', 'messico'],
      GT: ['guatemala'],
      HN: ['honduras'],
      CR: ['costa rica'],
      PA: ['panama'],
      DO: ['dominikanische republik', 'dominican republic', 'republique dominicaine', 'repubblica dominicana', 'republica dominicana'],
      CO: ['kolumbien', 'colombia', 'colombie'],
      EC: ['ecuador', 'equateur'],
      PE: ['peru', 'perou'],
      BR: ['brasilien', 'brazil', 'bresil', 'brasile', 'brasil'],
      CL: ['chile', 'cile'],
      AR: ['argentinien', 'argentina', 'argentine'],
      UY: ['uruguay'],
      IN: ['indien', 'india', 'inde'],
      LK: ['sri lanka'],
      CN: ['china', 'chine', 'cina'],
      VN: ['vietnam', 'viet nam'],
      TH: ['thailand', 'thailande', 'tailandia'],
      ID: ['indonesien', 'indonesia', 'indonesie'],
      AU: ['australien', 'australia', 'australie'],
      NZ: ['neuseeland', 'new zealand', 'nouvelle zelande', 'nuova zelanda', 'nueva zelanda', 'nieuw zeeland']
    };
    const ORIGIN_COUNTRIES = {};
    Object.keys(ORIGIN_NAMES).forEach(code => {
      ORIGIN_NAMES[code].forEach(name => { ORIGIN_COUNTRIES[name] = code; });
    });

    // ISO codes named in a printed origin, in printed order, no repeats.
    // A two-letter code printed in capitals ("Herkunft: ES") counts too,
    // but only for a code in the table.
    function originCodes(text) {
      if (isBlank(text)) return [];
      const raw = String(text);
      const words = raw.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ß/g, 'ss')
        .toLowerCase().replace(/[^a-z]+/g, ' ').trim().split(' ').filter(Boolean);
      const capitals = raw.replace(/[^A-Za-z]+/g, ' ').trim().split(' ');
      const found = [];
      for (let i = 0; i < words.length; i++) {
        let code = '';
        for (let len = 3; len >= 1 && !code; len--) {
          if (i + len > words.length) continue;
          const phrase = words.slice(i, i + len).join(' ');
          if (ORIGIN_COUNTRIES[phrase]) {
            code = ORIGIN_COUNTRIES[phrase];
            i += len - 1;
          }
        }
        if (!code && words[i].length === 2) {
          const upper = words[i].toUpperCase();
          if (ORIGIN_NAMES[upper] && capitals.indexOf(upper) !== -1) code = upper;
        }
        if (code && found.indexOf(code) === -1) found.push(code);
      }
      return found;
    }

    function originFrom(text, source) {
      const printed = cleanText(text, CONFIG.RAW_MAX_VALUE_CHARS);
      if (!printed) return null;
      const codes = originCodes(printed);
      if (codes.length === 0) return null;
      const out = {};
      if (codes.length === 1) out.value = codes[0];
      out.printed = printed;
      out.source = source;
      return out;
    }

    // The tag first; the pack only when the tag names no country (no
    // origin line, or one that reads "s. Etikett"). A pack is only here
    // when its bind was "high" and checkBind() agreed.
    function buildCountryOfOrigin(label, packaging) {
      const extras = Array.isArray(label.extras) ? label.extras : [];
      const tagOrigin = extras.find(extra => extra && String(extra.key || '').trim().toLowerCase() === 'origin' && !isBlank(extra.value));
      const fromTag = tagOrigin ? originFrom(tagOrigin.value, 'tag') : null;
      const fromPack = packaging ? originFrom(packaging.origin_on_pack, 'pack') : null;
      if (fromTag && fromPack && fromTag.value && fromPack.value && fromTag.value !== fromPack.value) {
        console.warn(`Origin on the tag (${fromTag.printed}) and on the pack (${fromPack.printed}) disagree - keeping the tag`);
      }
      return fromTag || fromPack;
    }

    function buildRawJson(label, unitInfo, unitCheck, upcType, packaging, pluRaw) {
      const raw = {};
      // Where on the fixture this row came from - the reviewer's way back to
      // the tag in the photo, and what the duplicate check keys on.
      const location = cleanText(label.tagLocation, CONFIG.RAW_MAX_VALUE_CHARS);
      if (location) raw.tag_location = location;
      const box = normalizeBox(label.box2d);
      if (box) raw.box_2d = box;
      if (upcType) raw.upc_type = upcType;
      // GS1 prefix 2 is a restricted-circulation number: the store's own
      // code for something it packs or weighs in store (REWE's "21077524",
      // a US random-weight UPC), not a GTIN that identifies the product
      // anywhere else.
      if (upcType === 'gtin' && /^2/.test(normalizeUpc(label.upc).value)) raw.upc_scope = 'store';
      // The printed produce-code text, kept whenever it did not become the
      // UPC (a PLU printed in the article-number slot, say).
      if (pluRaw) raw.plu_raw = pluRaw;
      const otherArticle = nonstandardArticleNumber(label);
      if (otherArticle) raw.article_number_nonstandard = otherArticle;
      // printed is the token as printed, so cents vs euros and the basis
      // survive; a response without it falls back to the number.
      if (unitInfo) {
        raw.unit_price = {
          printed: unitInfo.printed || formatPrice(unitInfo.amount),
          per: String(label.unitPriceBasis || '').trim()
        };
        // Always one of three: valid, inconsistent, or ambiguous with the
        // reason the comparison could not run (see checkUnitPrice).
        raw.unit_price.check = unitCheck ? unitCheck.result : 'ambiguous';
        if (unitCheck && unitCheck.reason) raw.unit_price.check_reason = unitCheck.reason;
      }

      const priceStrings = buildPriceStrings(label.rawPriceStrings);
      if (priceStrings) raw.raw_price_strings = priceStrings;

      const confidence = buildConfidence(label.confidence);
      if (confidence) raw.confidence = confidence;

      const extras = Array.isArray(label.extras) ? label.extras : [];

      // organic_code is a standard key, not an extra: the control code as
      // printed ("DE-ÖKO-006"). On a shelf label a code is the organic mark,
      // because the label describes the whole product. On a PACK it is not:
      // the pack prints it whenever one ingredient is organic (CM-2422), so
      // only the pack's seal or name makes the product organic (CM-2423).
      const organicCode = extras.find(extra => extra && String(extra.key || '').trim().toLowerCase() === 'organic_code' && !isBlank(extra.value));
      if (organicCode) raw.organic_code = String(organicCode.value).trim().slice(0, CONFIG.RAW_MAX_VALUE_CHARS);
      const packOrganic = !!(packaging && packaging.organic_on_pack);
      if (label.organic === true || raw.organic_code || packOrganic) raw.organic = true;
      if (packaging && (packaging.organic_on_pack || packaging.organic_code_on_pack)) {
        packaging = Object.assign({}, packaging);
        delete packaging.organic_on_pack;
        // The pack's code is lifted next to organic only when the product
        // is organic; otherwise it stays in packaging, where it describes
        // the ingredients it was printed for.
        if (raw.organic && !raw.organic_code && packaging.organic_code_on_pack) {
          raw.organic_code = packaging.organic_code_on_pack.slice(0, CONFIG.RAW_MAX_VALUE_CHARS);
          delete packaging.organic_code_on_pack;
        }
        if (Object.keys(packaging).length === 0) packaging = null;
      }

      // Tag first, pack second - see buildCountryOfOrigin. The pack's text
      // leaves the packaging block when it is the one used.
      const origin = buildCountryOfOrigin(label, packaging);
      if (origin) {
        if (origin.source === 'pack') {
          packaging = Object.assign({}, packaging);
          delete packaging.origin_on_pack;
          if (Object.keys(packaging).length === 0) packaging = null;
        }
        // source is only for choosing above; it is not written out.
        delete origin.source;
        raw.country_of_origin = origin;
      }

      // The package barcode sits at the top level next to the UPC, not
      // inside packaging. Set before the extras so none can claim the key.
      if (packaging && packaging.package_barcode) {
        raw.package_barcode = packaging.package_barcode;
        packaging = Object.assign({}, packaging);
        delete packaging.package_barcode;
        if (Object.keys(packaging).length === 0) packaging = null;
      }

      let written = 0;
      for (const extra of extras) {
        if (!extra || isBlank(extra.key) || isBlank(extra.value)) continue;
        if (written >= CONFIG.RAW_MAX_EXTRAS) break;
        const key = String(extra.key).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
        if (!key || raw[key] !== undefined) continue;
        raw[key] = String(extra.value).trim().slice(0, CONFIG.RAW_MAX_VALUE_CHARS);
        written++;
      }

      // Last, so the extras caps above never apply to it. "packaging" is
      // a reserved key, so an extra that happened to be called
      // "packaging" cannot displace it.
      if (packaging) raw.packaging = packaging;

      return Object.keys(raw).length > 0 ? JSON.stringify(raw) : '';
    }

    // -----------------------------------------------------------------
    // Rows
    // -----------------------------------------------------------------

    const EMPTY_USAGE = { inputTokens: 0, outputTokens: 0, thoughtsTokens: 0, cachedTokens: 0, totalTokens: 0, cost: 0 };

    // ISO 8601 in UTC to the second: 2026-10-28T14:05:09Z.
    function nowStamp() {
      return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    }

    function hasPrice(label) {
      return !!label && (parsePrice(label.regularPrice) !== null || parsePrice(label.promoPrice) !== null ||
        parsePrice(label.loyaltyPrice) !== null || variableWeightOf(label) !== null);
    }

    function baseRow(imagesInput, imageUrl, lastSeen, country, currency, usage, multiple, clean) {
      return {
        images: imagesInput,
        UPC: '',
        SKU: '',
        DESCRIPTION: '',
        BRAND: '',
        ITEM_SIZE: '',
        ITEM_UOFM: '',
        ITEM_SIZE_UOFM: '',
        PACK_SIZE: '1',
        IMAGE_URL: imageUrl,
        COUNTRY: country,
        CURRENCY: currency,
        CATEGORY_L1: '',
        CATEGORY_L2: '',
        CATEGORY_L3: '',
        REG_MULTIPLE: '',
        REG_PRICE: '',
        PROMO_MULTIPLE: '',
        PROMO_PRICE: '',
        LOYALTY_MULTIPLE: '',
        LOYALTY_PRICE: '',
        LAST_SEEN: lastSeen,
        RAW_DATA_JSON: '',
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        thoughtsTokens: usage.thoughtsTokens,
        cachedTokens: usage.cachedTokens,
        totalTokens: usage.totalTokens,
        cost: usage.cost,
        MultipleProducts: multiple,
        clean: clean
      };
    }

    // One output row.
    function buildRow(label, ctx, usage, multiple, packaging) {
      const detected = normalizeCountry(label.country);
      const country = (ctx.pinnedCountry && (CONFIG.COUNTRY_OVERRIDES_MODEL || !detected))
        ? ctx.pinnedCountry
        : detected;
      if (ctx.pinnedCountry && detected && detected !== ctx.pinnedCountry) {
        console.warn(`Tag reads as ${detected} but the agent is pinned to ${ctx.pinnedCountry}`);
      }

      const row = baseRow(ctx.imagesInput, ctx.imageUrl, ctx.lastSeen, country,
        resolveCurrency(label.currency, country), usage, multiple, 'Clean');

      // Sold by weight: 1 kg at the unit price (see variableWeightOf). A
      // pack price on such a tag is for one pack's weight, so it is not
      // written; raw_price_strings still has it.
      const byWeight = variableWeightOf(label);
      if (byWeight) console.log(`Sold by weight - 1 ${byWeight.uom} at ${byWeight.price} - "${label.name || 'unnamed tag'}"`);
      const regular = byWeight ? byWeight.price : parsePrice(label.regularPrice);
      const promo = byWeight ? null : parsePrice(label.promoPrice);
      row.REG_PRICE = formatPrice(regular);
      row.REG_MULTIPLE = parseMultiple(byWeight ? '1' : label.regularMultiple, regular !== null);
      row.PROMO_PRICE = formatPrice(promo);
      row.PROMO_MULTIPLE = parseMultiple(label.promoMultiple, promo !== null);
      const loyalty = byWeight ? null : parsePrice(label.loyaltyPrice);
      row.LOYALTY_PRICE = formatPrice(loyalty);
      row.LOYALTY_MULTIPLE = parseMultiple(label.loyaltyMultiple, loyalty !== null);

      const brand = displayCase(label.brandDisplay, label.brand);
      row.BRAND = brand;
      row.DESCRIPTION = buildDescription(brand, displayCase(label.nameDisplay, label.name));

      // The tag's own size; else a count-only pack ("18x2er" -> 2 Ct x 18).
      const printedSize = parseQuantity(label.itemSize, label.itemUom);
      const countOnly = printedSize === null ? countOnlyOf(label) : null;
      const size = byWeight ? byWeight.size : (printedSize !== null ? printedSize : (countOnly ? countOnly.size : null));
      const uom = byWeight ? byWeight.uom : (printedSize !== null ? normalizeUom(label.itemUom) : (countOnly ? countOnly.uom : ''));
      row.ITEM_SIZE = size === null ? '' : String(size);
      row.ITEM_UOFM = size === null ? '' : uom;
      row.ITEM_SIZE_UOFM = size === null ? '' : (uom ? `${size} ${uom}` : String(size));
      // Items per package: the count printed for a multipack, else 1 -
      // never empty, downstream needs the default.
      const packCount = byWeight ? 1 : (countOnly ? countOnly.count : packCountOf(label));
      row.PACK_SIZE = String(packCount);

      // A PLU the model filed as the article number is moved to UPC, and a
      // number that is the PLU is never also shipped as the SKU. A PLU too
      // short to ship still blocks the SKU: the tag said that number is a
      // produce code, so it is not an article number either.
      const pluInId = labelledPlu(label.productId);
      let upc = normalizeUpc(label.upc);
      if (!upc.value && pluInId.value) upc = { value: pluInId.value, type: 'plu', raw: pluInId.raw };
      if (!upc.value && !upc.raw && pluInId.raw) upc = { value: '', type: '', raw: pluInId.raw };
      row.UPC = upc.value;
      row.SKU = pluInId.raw ? '' : resolveSku(label);
      if (upc.type === 'plu' && row.SKU === upc.value) row.SKU = '';

      // The check compares in main currency units, so a printed "67.2¢"
      // is checked as 0.672, never as 67.2.
      const unitInfo = readUnitPrice(label);
      const unitPrice = unitInfo && unitInfo.effective !== undefined ? unitInfo.effective : parsePrice(label.unitPrice);
      const prices = [];
      if (regular !== null) prices.push({ price: regular, multiple: Number(row.REG_MULTIPLE) });
      if (promo !== null) prices.push({ price: promo, multiple: Number(row.PROMO_MULTIPLE) });
      if (loyalty !== null) prices.push({ price: loyalty, multiple: Number(row.LOYALTY_MULTIPLE) });
      const unitCheck = unitInfo ? checkUnitPrice(prices, size, uom, unitPrice, label.unitPriceBasis, packCount) : null;
      if (unitCheck && unitCheck.result === 'inconsistent') {
        console.warn(`Unit price ${label.unitPrice}/${label.unitPriceBasis} does not match ${label.regularPrice || label.promoPrice || label.loyaltyPrice} for ${label.itemSize}${label.itemUom} - "${row.DESCRIPTION}"`);
        // One of price, size or unit price was misread; nothing is blanked,
        // but the row stops claiming to be Clean.
        if (CONFIG.UNIT_PRICE_MISMATCH_FLAG) row.clean = CONFIG.UNIT_PRICE_MISMATCH_FLAG;
      } else if (unitCheck && unitCheck.result === 'ambiguous') {
        // The unit price could not be verified. Nothing is blanked, but a
        // reviewer looks at it before it is trusted.
        console.log(`Unit price ${label.unitPrice}/${label.unitPriceBasis} not verifiable (${unitCheck.reason}) - "${row.DESCRIPTION}"`);
        if (CONFIG.UNIT_PRICE_AMBIGUOUS_FLAG) row.clean = CONFIG.UNIT_PRICE_AMBIGUOUS_FLAG;
      }

      row.RAW_DATA_JSON = buildRawJson(label, unitInfo, unitCheck, upc.type, packaging,
        upc.raw && upc.raw !== row.UPC ? upc.raw : '');

      return row;
    }

    // -----------------------------------------------------------------
    // Main
    // -----------------------------------------------------------------

    const lastSeen = nowStamp();

    // Loaded from GitHub by default.loader.js, Mozenda never fills the
    // placeholders in this file, so the loader passes the filled inputs in
    // window.MOZENDA_INPUTS. Pasted into the agent directly, that object is
    // absent and the placeholders below are filled as before.
    const agentInputs = (typeof window !== 'undefined' && window.MOZENDA_INPUTS) || {};

    // Optional market pin. Add a Country input to the Mozenda agent to
    // use it; an unfilled placeholder is ignored.
    const pinnedCountry = normalizeCountry(readAgentInput('Country' in agentInputs ? agentInputs.Country : '%Country%') || CONFIG.DEFAULT_COUNTRY);
    if (pinnedCountry) console.log(`Market pinned to ${pinnedCountry}`);
    const pinnedCurrency = COUNTRY_CURRENCY[pinnedCountry] || '';

    // ONE image per run. The input is still split on "|" because Mozenda
    // has delivered a pipe-separated list before; anything past the first
    // link is ignored rather than silently changing what was read.
    const imagesInput = readAgentInput('imageURL' in agentInputs ? agentInputs.imageURL : '%imageURL%');
    const links = imagesInput.split('|').map(url => url.trim()).filter(url => url);
    if (links.length > 1) {
      console.warn(`The imageURL input carried ${links.length} links - only the first is read`);
    }
    const imageUrl = links[0] || '';

    if (!imageUrl) {
      console.error('No image URL in the imageURL input');
      M_SetFieldValues(baseRow(imagesInput, '', lastSeen, pinnedCountry, pinnedCurrency, EMPTY_USAGE, 'no', 'Error'));
      M_StopWaiting();
      return;
    }

    let extraction;
    try {
      try {
        extraction = await extractProductInfo(imageUrl, apiKeyValue, pinnedCountry);
      } catch (error) {
        if (!error.retryLean) throw error;
        console.warn(`${error.message} - retrying without the long pack text`);
        extraction = await extractProductInfo(imageUrl, apiKeyValue, pinnedCountry, true);
        extraction.usage = addUsage(error.usage, extraction.usage);
        extraction.leanReason = error.leanReason;
      }
    } catch (error) {
      console.error(`Extraction error: ${error.message}`);
      if (CONFIG.STOP_ON_EXTRACTION_ERROR) {
        // The call failed, so we did not learn that the shelf was empty -
        // we learned nothing. Writing a row would record a non-result as a
        // result and make the item look processed, so it goes back to
        // Mozenda as a failed item instead.
        M_StopWithError('Extraction Error', error.message);
        return;
      }
      M_SetFieldValues(baseRow(imagesInput, imageUrl, lastSeen, pinnedCountry, pinnedCurrency, EMPTY_USAGE, 'no', 'Error'));
      M_StopWaiting();
      return;
    }

    // tagIndex counts positions in the array the MODEL returned, so
    // binding happens before the no-price tags are filtered out. Filtering
    // first would shift every index by the number of skipped tags.
    const allLabels = Array.isArray(extraction.labels) ? extraction.labels : [];
    const boundPackages = bindPackages(extraction.packages, allLabels);

    // One physical tag, one row. The prompt makes the model name each tag's
    // place on the fixture before reading it, which gives a dedup key that
    // does not depend on the product: two genuinely different tags can carry
    // the same name, price and size (a honey sold in a bottle and a jar),
    // and those must both survive - but one tag read twice cannot.
    const seenLocations = new Set();

    const kept = [];
    allLabels.forEach((label, index) => {
      if (!hasPrice(label)) return;

      const location = String(label.tagLocation || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      if (location) {
        if (seenLocations.has(location)) {
          console.warn(`Row dropped - "${label.tagLocation}" was already written, so this is the same tag read twice`);
          return;
        }
        seenLocations.add(location);
      }

      // costco.js's rule, off by default - see CONFIG.
      if (CONFIG.REQUIRE_ID_WITH_PRICE && !resolveSku(label)) {
        console.log(`Row dropped - no readable article number on "${label.name || 'unnamed tag'}"`);
        return;
      }
      kept.push({ label, packaging: boundPackages.get(index) || null });
    });

    const labels = kept.map(entry => entry.label);
    const usage = extraction.usage || EMPTY_USAGE;

    if (boundPackages.size > 0) {
      const landed = kept.filter(entry => entry.packaging).length;
      console.log(`Packaging bound to ${landed} of ${kept.length} row(s)`);
      if (landed < boundPackages.size) {
        console.warn(`${boundPackages.size - landed} package(s) were bound to a tag that produced no row and are discarded with it`);
      }
    }

    if (labels.length === 0) {
      console.log('No tag with a readable price');
      M_SetFieldValues(baseRow(imagesInput, imageUrl, lastSeen, pinnedCountry, pinnedCurrency, usage, 'no', 'Clean'));
      M_StopWaiting();
      return;
    }

    // Split the call's cost equally across the rows it produced.
    const count = labels.length;
    const split = {
      inputTokens: Math.round(usage.inputTokens / count),
      outputTokens: Math.round(usage.outputTokens / count),
      thoughtsTokens: Math.round(usage.thoughtsTokens / count),
      cachedTokens: Math.round(usage.cachedTokens / count),
      totalTokens: Math.round(usage.totalTokens / count),
      cost: parseFloat((usage.cost / count).toFixed(6))
    };

    const ctx = { imagesInput, imageUrl, lastSeen, pinnedCountry };
    const rows = kept.map(entry => buildRow(entry.label, ctx, split, count > 1 ? 'yes' : 'no', entry.packaging));
    console.log(`Found ${rows.length} product(s)`);

    // Every tag has its own article number, so one repeated across rows
    // was copied rather than read. The prompt asks for null; this enforces
    // it.
    const skuCount = {};
    rows.forEach(row => { if (row.SKU) skuCount[row.SKU] = (skuCount[row.SKU] || 0) + 1; });
    rows.forEach(row => {
      if (skuCount[row.SKU] > 1) {
        console.warn(`Dropping SKU ${row.SKU} - it appears on ${skuCount[row.SKU]} rows`);
        row.SKU = '';
      }
    });

    if (extraction.leanReason) rows.forEach(row => markLeanRetry(row, extraction.leanReason));
    M_SetFieldValues(rows.length === 1 ? rows[0] : rows);
    M_StopWaiting();

  } catch (error) {
    console.error('Script error:', error);
    M_StopWithError('Script Error', error.message);
  }
})();
