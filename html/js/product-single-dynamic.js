// Wires html/product-single.html (?slug=...) to a real product from the Saint Roman admin panel
// (server/routes/public.js: GET /api/public/products/:slug), following the project's convention
// for dynamic pages (mega-menu-dynamic.js, blog-single-dynamic.js, homepage-dynamic-sections.js).
//
// Fixes, each verified against the actual data shape before being written:
//   1. Product image never rendered at all (the sliders were 100% static demo images). The
//      single-product endpoint was also selecting the unused `product_images` gallery table
//      instead of the `image_url` column the admin's image upload actually writes to (see the
//      products.image_url comment in server/routes/public.js). There's one image per product,
//      not a gallery, so it's applied to every slide in both the big slider and the thumbnail
//      strip, matching how the rest of the storefront (products.html, homepage) already do it.
//   2. Price used '$' + toFixed(2); now uses the shared EllroaCurrency.format() (js/currency.js).
//   3. Description/Additional Information/Reviews tabs were the same static template copy on
//      every product. Description comes from products.description (real column), reformatted
//      from plain text into real <p>/<ul><li> markup via js/text-format.js so it matches the
//      paragraph breaks and feature lists the admin actually typed, instead of one run-on
//      paragraph. Additional Information comes from products.specifications (jsonb,
//      phase8_product_specifications.sql) — a flexible label/value store filled in per-product
//      via the admin's product form, since no category-agnostic fixed columns for this exist or
//      make sense (a t-shirt's Fit/Neckline don't apply to a watch or a lipstick). Both tabs
//      honestly say so if nothing is set. There is no reviews table anywhere in
//      server/supabase/*.sql, so Reviews honestly shows "No reviews yet" / "Reviews (0)" instead
//      of 50 fake ones.
//   4. Related products reused the existing GET /products?category=<slug> endpoint (same one
//      products.html uses for the main grid) instead of a new endpoint or fabricated data —
//      fetches products in the same category, excludes the current product, and shows however
//      many are actually available (0-4).
//   5. Wishlist and Compare were both dead `<a href="#">` icon links next to Add To Cart.
//      Wishlist reuses the real authenticated wishlist API (server/routes/customer.js, already
//      consumed by account-wishlist.js) via SaintRomanAuth — no new endpoint. Compare has no backend
//      and isn't getting one; it's a small localStorage module (js/saint-roman-compare.js), same tier
//      as js/saint-roman-cart.js. See initWishlistButton()/initCompareButton() below.
(function () {
    // Local dev/testing hits the local API server (server/.env PORT=4000) instead of the deployed
    // one, so changes here and in the seeded DB show up immediately without a deploy.
    var API_BASE = (location.hostname === 'localhost' || location.hostname === '127.0.0.1')
        ? 'http://localhost:4000/api/public'
        : 'https://saint-roman-main.onrender.com/api/public';
    var slug = SaintRomanRoute.param(/^\/product\/([^/?#]+)/, 'slug');
    var currentProduct = null;

    var VISITOR_STORAGE_KEY = 'saint_roman_visitor_id';
    function getVisitorId() {
        try {
            var id = localStorage.getItem(VISITOR_STORAGE_KEY);
            if (!id) {
                id = (window.crypto && crypto.randomUUID)
                    ? crypto.randomUUID()
                    : 'v_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
                localStorage.setItem(VISITOR_STORAGE_KEY, id);
            }
            return id;
        } catch (e) {
            return 'v_anon_' + Date.now().toString(36);
        }
    }

    function recordRecentlyViewed(product) {
        if (!product || !product.id) return;
        var visitorId = getVisitorId();
        var sessionPromise = (typeof SaintRomanAuth !== 'undefined' && SaintRomanAuth.getSession)
            ? SaintRomanAuth.getSession().catch(function () { return null; })
            : Promise.resolve(null);

        sessionPromise.then(function (session) {
            var headers = { 'Content-Type': 'application/json' };
            if (session && session.access_token) {
                headers.Authorization = 'Bearer ' + session.access_token;
            }
            fetch(API_BASE + '/recently-viewed', {
                method: 'POST',
                headers: headers,
                body: JSON.stringify({ product_id: product.id, visitor_id: visitorId }),
            }).catch(function () { /* best-effort tracking */ });
        });
    }

    // Currently selected real variant (set by renderVariantPicker below, updated whenever the
    // shopper changes the colour/size radios). Add To Cart must use this — never
    // product_variants[0] — otherwise every product behaves as if only its first admin-entered
    // variant exists, and the on-page colour/size selection has no effect on what's purchased.
    var selectedVariant = null;

    document.getElementById('add-to-cart-btn').addEventListener('click', async function (e) {
        e.preventDefault();
        if (!currentProduct) return;

        // Cart requires a real account, same as Wishlist below — no guest cart.
        var session = await SaintRomanAuth.requireLogin();
        if (!session) return;

        var variant = selectedVariant;
        if (!variant) {
            alert('Please select the available colour/size combination.');
            return;
        }
        if (variant.stock_quantity <= 0) {
            alert('This colour/size combination is out of stock.');
            return;
        }

        var qty = parseInt(document.getElementById('product-qty').value, 10) || 1;

        EllroaCart.add({
            variantId: variant.id,
            productSlug: currentProduct.slug,
            productName: currentProduct.name,
            variantLabel: [variant.size, variant.color].filter(Boolean).join(' / ') || null,
            // The cart page used to render images/product-image-1.png for every line, so a
            // three-item cart showed the same stock photo three times. Carry the real image
            // through so the shopper can recognise what they picked.
            imageUrl: currentProduct.image_url || null,
            price: variant.price,
            quantity: qty,
        });

        // add() only schedules a debounced background sync — navigating away immediately after
        // would cancel it before it ever fires (the browser drops pending timers on unload), so
        // the cart would never reach the server. Await an immediate sync instead; syncNow()
        // already swallows its own errors, so this never blocks the redirect on a failure.
        await EllroaCart.syncNow();

        window.location.href = '/cart';
    });

    // ─── Variant picker (colour / size) ────────────────────────────────
    //
    // product-single.html shipped with 5 static colour swatches and 6 static sizes that were the
    // same on every product page regardless of what the admin actually entered for that product
    // (product_variants: {id, size, color, price, stock_quantity} — server/routes/public.js). This
    // renders only the colour/size values that actually exist on this product's variants (e.g. a
    // product with a single "M / Yellow" variant shows exactly one size button and one swatch,
    // both pre-selected) and keeps `selectedVariant` above in sync with whatever's clicked.
    function uniqueValues(variants, key) {
        var values = variants.map(function (v) { return v[key]; }).filter(Boolean);
        return values.filter(function (v, i) { return values.indexOf(v) === i; });
    }

    // Variant colour is free text typed into the admin's Variants row ("Mustard Yellow", "Blush
    // White", "peach", ...), then dropped straight into a swatch's `background` as a raw CSS
    // colour value. A single CSS keyword ("Red", "navy") works fine that way, but any two-word
    // name is invalid CSS and a browser drops the whole declaration — the swatch renders blank/
    // white instead of the colour, which is what was happening to "Mustard Yellow".
    //
    // EXTENDED_COLOR_NAMES covers the fashion colour words that aren't CSS keywords at all
    // (mustard, blush, peach, champagne, ...) plus the common two-word names built from them, so
    // admins can keep typing natural colour names and the swatch still renders. Keyed by the name
    // lowercased with all whitespace/hyphens/underscores stripped, so "Mustard Yellow",
    // "mustard-yellow" and "MUSTARD_YELLOW" all hit the same entry.
    var EXTENDED_COLOR_NAMES = {
        mustard: '#e1ad01', mustardyellow: '#e1ad01', mustardgold: '#d4af37',
        blush: '#f2c6c2', blushpink: '#f2c6c2', blushwhite: '#f7ece9', blushred: '#e8918a',
        peach: '#ffcba4', peachpink: '#ffcba4',
        nude: '#e3bc9a', champagne: '#f7e7ce', ivory: '#fffff0', cream: '#fffdd0', eggshell: '#f0ead6',
        charcoal: '#36454f', charcoalgrey: '#36454f', charcoalgray: '#36454f', slate: '#708090',
        burgundy: '#800020', maroon: '#800000', wine: '#722f37', winered: '#722f37', oxblood: '#4a0404',
        camel: '#c19a6b', tan: '#d2b48c', khaki: '#c3b091', beige: '#f5f5dc', taupe: '#483c32',
        rust: '#b7410e', terracotta: '#e2725b', brick: '#cb4154', brickred: '#cb4154',
        olive: '#808000', oliveGreen: '#556b2f', sage: '#9caf88', sagegreen: '#9caf88', forestgreen: '#228b22',
        mint: '#aaf0d1', mintgreen: '#98ff98', seafoam: '#93e9be',
        coral: '#ff7f50', salmon: '#fa8072', turquoise: '#40e0d0', teal: '#008080', tealblue: '#367588',
        lavender: '#e6e6fa', lilac: '#c8a2c8', plum: '#8e4585', mauve: '#e0b0ff', orchid: '#da70d6',
        navy: '#000080', navyblue: '#000080', skyblue: '#87ceeb', royalblue: '#4169e1', cobalt: '#0047ab',
        emerald: '#50c878', emeraldgreen: '#50c878', bottlegreen: '#006a4e',
        gold: '#ffd700', rosegold: '#b76e79', rose: '#ff007f', dustyrose: '#c08081', dustypink: '#d8a6a6',
        wheat: '#f5deb3', apricot: '#fbceb1', copper: '#b87333', bronze: '#cd7f32', chocolate: '#7b3f00',
        offwhite: '#f8f6f0', pearl: '#eae0c8', silver: '#c0c0c0', gunmetal: '#2a3439',
    };

    // Returns a CSS-safe colour value for `rawColor`: itself if a browser already understands it
    // as a colour keyword (covers every plain CSS name — "Red", "Black", "white", ...), the
    // extended fashion-colour lookup above if not, or a neutral grey as a last resort so an
    // unrecognised name still shows *a* swatch instead of an invisible blank one.
    function resolveSwatchColor(rawColor) {
        var probe = new Option().style;
        probe.color = rawColor;
        if (probe.color !== '') return rawColor;

        var key = String(rawColor).trim().toLowerCase().replace(/[\s_-]+/g, '');
        if (EXTENDED_COLOR_NAMES[key]) return EXTENDED_COLOR_NAMES[key];

        return '#cccccc';
    }

    function findVariant(variants, color, size, cupSize) {
        return variants.filter(function (v) {
            return (color === null || v.color === color) &&
                (size === null || v.size === size) &&
                (cupSize === null || v.cup_size === cupSize);
        })[0] || null;
    }

    function renderVariantPicker(product) {
        var variants = product.product_variants || [];
        var colors = uniqueValues(variants, 'color');
        var sizes = uniqueValues(variants, 'size');
        // Band sizes are near-always plain numbers (32, 34, 36...) and read oddly in whatever
        // order product_variants rows happen to come back in (34 before 32). Sort ascending
        // whenever every value actually is one — left alone for non-numeric sizing (S/M/L, a
        // "90-95" range) rather than risk a wrong order for those.
        if (sizes.length > 1 && sizes.every(function (s) { return s !== '' && isFinite(Number(s)); })) {
            sizes.sort(function (a, b) { return Number(a) - Number(b); });
        }
        // Second size dimension, bras only (Band Size + Cup/Type — Zivame/Marks & Spencer
        // style). Whether this product HAS one at all (hasCupDimension) is global — some
        // variant somewhere has a cup_size — but which cups are offered is always relative to
        // whichever band (and, where set, colour) is currently picked, same as M&S: picking 40
        // only offers the cups that band actually comes in, not every cup across every band.
        var cupSizes = uniqueValues(variants, 'cup_size');
        var hasCupDimension = cupSizes.length > 0;
        // Set by renderCupOptionsForSize() below, read by updateSelection() so it can tell
        // "cups exist for this band, just pick one" apart from "this band/colour has no cups at
        // all" — the latter is an unavailable combination, not a prompt to do something.
        var cupsAvailableForSelection = 0;

        var colorSection = document.getElementById('product-color-section');
        var colorOptions = document.getElementById('product-color-options');
        var sizeSection = document.getElementById('product-size-section');
        var sizeOptions = document.getElementById('product-size-options');
        var cupSection = document.getElementById('product-cup-section');
        var cupOptions = document.getElementById('product-cup-options');
        var message = document.getElementById('product-variant-message');

        // Defaults to whichever colour's photo is products.image_url — the same photo every
        // listing card, the homepage and search results show for this product — not just
        // colors[0] (whatever order product_variants rows happen to come back in). Opening a
        // product on a different colour than the one just clicked is exactly the "wait, this
        // isn't the one I picked" moment this avoids.
        var primaryColorMatch = product.image_url
            ? (product.product_images || []).filter(function (img) { return img.url === product.image_url; })[0]
            : null;
        var selectedColor = (primaryColorMatch && colors.indexOf(primaryColorMatch.color) !== -1)
            ? primaryColorMatch.color
            : (colors[0] || null);
        // A bra's Cup/Type only makes sense once a Band Size is picked, so neither starts
        // pre-selected here — Size shows first, empty, same as M&S; Cup only appears (filtered
        // to whatever that band/colour actually has) once Size is clicked. A product with no
        // cup dimension at all keeps the old behaviour: first Size pre-selected immediately.
        var selectedSize = hasCupDimension ? null : (sizes[0] || null);
        var selectedCupSize = null;

        function updateSelection() {
            if (hasCupDimension && (!selectedSize || !selectedCupSize)) {
                selectedVariant = null;
                renderGalleryForColor(product, selectedColor);
                if (message) {
                    message.textContent = !selectedSize
                        ? 'Please select a size.'
                        : (cupsAvailableForSelection > 0 ? 'Please select a cup size.' : 'This combination is not available.');
                }
                return;
            }
            selectedVariant = findVariant(variants, selectedColor, selectedSize, selectedCupSize);
            renderGalleryForColor(product, selectedColor);
            if (!message) return;
            if (!selectedVariant) {
                message.textContent = 'This combination is not available.';
            } else if (selectedVariant.stock_quantity <= 0) {
                message.textContent = 'Out of stock.';
            } else {
                message.textContent = '';
            }
        }

        // Renders the Cup/Type row for whichever band size was just picked (or hides it, with
        // size === null, before any band has been picked yet).
        function renderCupOptionsForSize(size) {
            if (!cupSection || !cupOptions) return;
            var available = size
                ? uniqueValues(variants.filter(function (v) {
                    return v.size === size && (selectedColor === null || v.color === selectedColor);
                }), 'cup_size')
                : [];
            cupsAvailableForSelection = available.length;

            if (available.length === 0) {
                cupSection.style.display = 'none';
                cupOptions.innerHTML = '';
                return;
            }

            cupSection.style.display = '';
            cupOptions.innerHTML = available.map(function (cupSize, i) {
                var safeCupSize = EllroaText.escapeHtml(cupSize);
                return '<li><input type="radio" id="product-cup-' + i + '" name="CupSize" value="' + safeCupSize + '"><label for="product-cup-' + i + '">' + safeCupSize + '</label></li>';
            }).join('');

            available.forEach(function (cupSize, i) {
                document.getElementById('product-cup-' + i).addEventListener('change', function () {
                    selectedCupSize = cupSize;
                    updateSelection();
                });
            });
        }

        if (colorSection && colorOptions) {
            if (colors.length === 0) {
                colorSection.style.display = 'none';
                colorOptions.innerHTML = '';
            } else {
                colorSection.style.display = '';
                colorOptions.innerHTML = colors.map(function (color, i) {
                    var safeColor = EllroaText.escapeHtml(color);
                    var swatchColor = EllroaText.escapeHtml(resolveSwatchColor(color));
                    var isWhite = /^white$/i.test(String(color).trim());
                    // The selected ring (CSS: input:checked + .color-variant) picks up this
                    // swatch's own colour via --swatch-ring-color — except white, which gets a
                    // thin black ring instead of a literally invisible white-on-white one.
                    var ringColor = isWhite ? '#000000' : swatchColor;
                    // .color-variant's default border (var(--divider-color), a ~10%-opacity
                    // dark tint) reads fine against a saturated swatch, but is still too faint
                    // for white even unselected — override just the border colour for it.
                    var idleBorder = isWhite ? ';border-color:#000000' : '';
                    return '<input type="radio" name="color" id="product-color-' + i + '"' + (color === selectedColor ? ' checked' : '') + '>' +
                        '<label for="product-color-' + i + '" class="color-variant" style="background:' + swatchColor + ';--swatch-ring-color:' + ringColor + idleBorder + '" title="' + safeColor + '"></label>';
                }).join('');

                colors.forEach(function (color, i) {
                    document.getElementById('product-color-' + i).addEventListener('change', function () {
                        selectedColor = color;
                        // A different colour can offer a different band/cup combination, so the
                        // previously-picked cup may no longer be valid — re-evaluate rather than
                        // leaving a stale selection on screen.
                        if (hasCupDimension) {
                            selectedCupSize = null;
                            renderCupOptionsForSize(selectedSize);
                        }
                        updateSelection();
                    });
                });
            }
        }

        if (sizeSection && sizeOptions) {
            if (sizes.length === 0) {
                sizeSection.style.display = 'none';
                sizeOptions.innerHTML = '';
            } else {
                sizeSection.style.display = '';
                sizeOptions.innerHTML = sizes.map(function (size, i) {
                    var safeSize = EllroaText.escapeHtml(size);
                    var checked = hasCupDimension ? '' : (i === 0 ? ' checked' : '');
                    return '<li><input type="radio" id="product-size-' + i + '" name="Size" value="' + safeSize + '"' + checked + '><label for="product-size-' + i + '">' + safeSize + '</label></li>';
                }).join('');

                sizes.forEach(function (size, i) {
                    document.getElementById('product-size-' + i).addEventListener('change', function () {
                        selectedSize = size;
                        if (hasCupDimension) {
                            selectedCupSize = null;
                            renderCupOptionsForSize(size);
                        }
                        updateSelection();
                    });
                });
            }
        }

        if (hasCupDimension) {
            // selectedSize starts null, so this just hides the row until a band is picked.
            renderCupOptionsForSize(selectedSize);
        } else if (cupSection) {
            cupSection.style.display = 'none';
            if (cupOptions) cupOptions.innerHTML = '';
        }

        updateSelection();
    }

    // Per-colour photo galleries (product_images: {url, alt_text, position, color, sort_order} —
    // server/supabase/phase18_product_media_reviews.sql, uploaded per colour group in the admin's
    // product form). Groups by colour, main photo first then side photos in sort_order. A product
    // with no colour variation (or images not yet migrated to the new upload UI) keys everything
    // under '__default__' and falls back to the single products.image_url column.
    var imageGroups = null;

    function groupImagesByColor(product) {
        var groups = {};
        (product.product_images || []).forEach(function (img) {
            var key = img.color || '__default__';
            (groups[key] = groups[key] || []).push(img);
        });
        Object.keys(groups).forEach(function (key) {
            groups[key].sort(function (a, b) {
                if (a.position === b.position) return (a.sort_order || 0) - (b.sort_order || 0);
                return a.position === 'main' ? -1 : 1;
            });
        });
        return groups;
    }

    // Both sliders ship with exactly 4 fixed slides (main + up to 3 side shots — see
    // product-single.html). A colour swap only ever reassigns img src/alt on those existing
    // slides, never grows/shrinks the slide count, so Swiper (already initialised in
    // js/function.js) never needs a loop re-init. Fewer than 4 real photos in a group repeats the
    // last one to fill the remaining slides, same fallback the single-image version used.
    function renderGalleryForColor(product, color) {
        var group = (imageGroups && imageGroups[color || '__default__']) || (imageGroups && imageGroups.__default__) || [];
        var urls = group.map(function (img) { return img.url; });
        if (urls.length === 0 && product.image_url) urls = [product.image_url];
        if (urls.length === 0) return;

        ['product-thumb-slides', 'product-main-slides'].forEach(function (wrapperId) {
            var imgs = document.querySelectorAll('#' + wrapperId + ' img');
            imgs.forEach(function (img, i) {
                img.src = urls[i] || urls[urls.length - 1];
                img.alt = product.name || '';
            });
        });
    }

    function renderImages(product) {
        imageGroups = groupImagesByColor(product);
        var firstColor = (product.product_variants || []).map(function (v) { return v.color; }).filter(Boolean)[0] || null;
        renderGalleryForColor(product, firstColor);
    }

    // The admin's Description field (admin/src/pages/ProductsPage.tsx) is a plain <Textarea> —
    // authors write real paragraph breaks and feature lists into it (blank line = new paragraph,
    // consecutive lines = a list), but dumping that string straight into one <p> ignores all of
    // that structure since HTML collapses literal newlines. EllroaText.render (js/text-format.js)
    // rebuilds real <p>/<ul><li> markup so the storefront matches what's actually in the admin
    // textarea instead of running everything together into one paragraph.
    function renderDescriptionTab(product) {
        var el = document.getElementById('product-description-tab');
        if (!el) return;
        el.innerHTML = EllroaText.render(product.description, 'No description available yet.');
    }

    // products.specifications (jsonb, server/supabase/phase8_product_specifications.sql) — a
    // flexible label/value store filled in per-product from the admin's product edit form
    // (admin/src/pages/ProductsPage.tsx "Additional Information" section), since fixed columns
    // like material/fit/neckline only make sense for apparel and don't fit every category Saint Roman
    // sells (watches, beauty, accessories, ...). Real data only — no fallback to fabricated rows.
    function renderAdditionalInfo(product) {
        var container = document.getElementById('product-additional-info');
        if (!container) return;

        var specs = product.specifications || {};
        var rows = Object.keys(specs).filter(function (label) {
            return specs[label] !== null && specs[label] !== undefined && specs[label] !== '';
        });

        if (rows.length === 0) {
            container.innerHTML = '<p>No additional information available.</p>';
            return;
        }

        container.innerHTML = '<table>' + rows.map(function (label) {
            return '<tr><td><b>' + EllroaText.escapeHtml(label) + '</b></td><td>' + EllroaText.escapeHtml(specs[label]) + '</td></tr>';
        }).join('') + '</table>';
    }

    // product_reviews (server/supabase/phase18_product_media_reviews.sql) — published reviews
    // only, already sorted newest-first and aggregated (rating_avg/rating_count) by the public API.
    // Renders the Reviews(N) tab count, the review list itself, and the single Zivame-style rating
    // badge near the title (hidden entirely with no reviews yet, same honest-empty-state approach
    // the rest of this file already uses).
    // Zivame-style "Ratings & Reviews" summary — a big average score plus a 5→1 star
    // breakdown bar, computed client-side from the same published reviews the list below
    // already has (no extra endpoint/query needed). Left empty (and hidden via CSS :empty)
    // when the product has no reviews yet, same convention as the other rating elements.
    function renderRatingsSummary(reviews, avg) {
        var box = document.getElementById('ratings-summary-box');
        if (!box) return;
        if (reviews.length === 0) {
            box.innerHTML = '';
            return;
        }

        var counts = [0, 0, 0, 0, 0]; // index 0 = 5-star ... index 4 = 1-star
        reviews.forEach(function (r) {
            var idx = 5 - r.rating;
            if (idx >= 0 && idx < 5) counts[idx]++;
        });

        var bars = counts.map(function (n, idx) {
            var starLabel = 5 - idx;
            var pct = Math.round((n / reviews.length) * 100);
            return (
                '<div class="ratings-summary-bar-row">' +
                '<span class="ratings-summary-bar-label">' + starLabel + ' <i class="fa-solid fa-star"></i></span>' +
                '<div class="ratings-summary-bar-track"><div class="ratings-summary-bar-fill" style="width:' + pct + '%"></div></div>' +
                '<span class="ratings-summary-bar-pct">' + pct + '%</span>' +
                '</div>'
            );
        }).join('');

        box.innerHTML =
            '<div class="ratings-summary-score">' +
            '<h2>' + avg + ' <i class="fa-solid fa-star"></i></h2>' +
            '<p>' + reviews.length + ' Review' + (reviews.length === 1 ? '' : 's') + '</p>' +
            '</div>' +
            '<div class="ratings-summary-bars">' + bars + '</div>';
    }

    var REVIEWS_VISIBLE_COUNT = 3;

    function reviewCardHtml(r) {
        var titleLine = r.title ? '<p class="customer-review-item-title">' + EllroaText.escapeHtml(r.title) + '</p>' : '';
        var bodyLine = r.body ? '<p>' + EllroaText.escapeHtml(r.body) + '</p>' : '';
        var dateLabel = r.created_at
            ? new Date(r.created_at).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
            : '';
        return (
            '<div class="customer-review-item">' +
            '<div class="customer-review-item-header">' +
            '<span class="customer-review-item-star-pill">' + r.rating + ' <i class="fa-solid fa-star"></i></span>' +
            (dateLabel ? '<span class="customer-review-item-date">' + dateLabel + '</span>' : '') +
            '</div>' +
            '<div class="customer-review-item-content">' +
            titleLine +
            bodyLine +
            '<p class="customer-review-item-author">' + EllroaText.escapeHtml(r.author_name) + '</p>' +
            '</div>' +
            '</div>'
        );
    }

    function renderReviews(product) {
        var tab = document.getElementById('third-tab');
        var count = product.rating_count || 0;
        if (tab) tab.textContent = 'Reviews (' + count + ')';

        var reviews = product.product_reviews || [];
        renderRatingsSummary(reviews, product.rating_avg);

        var list = document.getElementById('product-reviews-list');
        if (!list) return;
        if (reviews.length === 0) {
            list.innerHTML = '<p>No reviews yet.</p>';
            return;
        }

        list.innerHTML = reviews.slice(0, REVIEWS_VISIBLE_COUNT).map(reviewCardHtml).join('');

        if (reviews.length > REVIEWS_VISIBLE_COUNT) {
            var viewAllBtn = document.createElement('button');
            viewAllBtn.type = 'button';
            viewAllBtn.className = 'btn-default view-all-reviews-btn';
            viewAllBtn.textContent = 'View All Reviews (' + reviews.length + ')';
            viewAllBtn.addEventListener('click', function () {
                list.innerHTML = reviews.map(reviewCardHtml).join('');
            });
            list.appendChild(viewAllBtn);
        }
    }

    // Related products: same category as the current product, real data only, reusing the
    // existing GET /products?category=<slug> endpoint (the same one products.html's main grid
    // uses) instead of adding a duplicate catalog query or a new endpoint.
    function loadRelatedProducts(product) {
        var section = document.querySelector('.related-products');
        var cards = document.querySelectorAll('.related-product-items-list .product-item');
        if (!section || !cards.length) return;

        var categorySlug = product.category && product.category.slug;
        if (!categorySlug) {
            section.style.display = 'none';
            return;
        }

        fetch(API_BASE + '/products?category=' + encodeURIComponent(categorySlug) + '&limit=' + (cards.length + 1))
            .then(function (res) { return res.json(); })
            .then(function (data) {
                var related = (data.products || []).filter(function (p) { return p.id !== product.id; }).slice(0, cards.length);

                if (related.length === 0) {
                    section.style.display = 'none';
                    return;
                }

                cards.forEach(function (card, i) {
                    if (i >= related.length) {
                        card.style.display = 'none';
                        return;
                    }
                    var p = related[i];
                    var href = '/product/' + encodeURIComponent(p.slug);

                    var img = card.querySelector('.product-item-image img');
                    if (img) {
                        img.src = p.image_url || 'images/product-image-1.png';
                        img.alt = p.name || '';
                    }
                    var imgLink = card.querySelector('.product-item-image a');
                    if (imgLink) imgLink.href = href;

                    var title = card.querySelector('.product-item-title a');
                    if (title) {
                        title.textContent = p.name;
                        title.href = href;
                    }

                    var priceEl = card.querySelector('.product-item-price h3');
                    if (priceEl) {
                        var html = EllroaCurrency.format(p.base_price);
                        if (p.compare_at_price && p.compare_at_price > p.base_price) {
                            html += ' <span>' + EllroaCurrency.format(p.compare_at_price) + '</span>';
                        }
                        priceEl.innerHTML = html;
                    }

                    var ratingEl = card.querySelector('.product-item-rating');
                    if (ratingEl) {
                        ratingEl.innerHTML = p.rating_count
                            ? p.rating_avg + ' <i class="fa-solid fa-star"></i> <span>(' + p.rating_count + ')</span>'
                            : '';
                    }
                });
            })
            .catch(function () {
                section.style.display = 'none';
            });
    }

    // ─── Toast ───────────────────────────────────────────────────────────
    //
    // No shared toast/notification component exists anywhere in html/js — checked saint-roman-cart.js
    // (pure localStorage, no UI at all) and checkout.html (a page-local inline #order-message
    // element wired to its own script, not reusable from here). This is a minimal, self-contained
    // one scoped to this page; styling lives in css/custom.css (.saint-roman-toast) so it matches the
    // site's existing look instead of being inline-styled.
    //
    // messageHtml is always a hardcoded string from this file (never user input), so innerHTML is
    // safe here — it's what lets the "Added to compare" toast include a real, clickable link to
    // compare.html without a second component.
    var toastTimer = null;
    function showToast(messageHtml) {
        var el = document.getElementById('saint-roman-toast');
        if (!el) {
            el = document.createElement('div');
            el.id = 'saint-roman-toast';
            el.className = 'saint-roman-toast';
            document.body.appendChild(el);
        }

        el.innerHTML = messageHtml;
        el.classList.add('is-visible');

        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () {
            el.classList.remove('is-visible');
        }, 2500);
    }

    // ─── Wishlist button ────────────────────────────────────────────────
    //
    // Reuses the real authenticated wishlist API (server/routes/customer.js: GET/POST /wishlist,
    // DELETE /wishlist/:productId — the same one account-wishlist.js already calls through
    // SaintRomanAuth.apiFetch). No new endpoint.
    //
    // SaintRomanAuth.apiFetch() redirects to login.html itself whenever there's no session — correct
    // for the click handler (wishlisting requires login), but wrong for the page-load status
    // check: an anonymous shopper just browsing a product page must not get bounced to login.html
    // merely because this code tried to read their wishlist. So the load-time check calls
    // SaintRomanAuth.getSession() first (never redirects on its own) and only calls apiFetch() if a
    // session actually exists.
    function setWishlistState(btn, active) {
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-label', active ? 'Remove from wishlist' : 'Add to wishlist');
    }

    function initWishlistButton(product) {
        var btn = document.getElementById('product-wishlist-btn');
        if (!btn) return;

        var visitorId = getVisitorId();
        var getSession = (typeof SaintRomanAuth !== 'undefined' && SaintRomanAuth.getSession)
            ? function () { return SaintRomanAuth.getSession().catch(function () { return null; }); }
            : function () { return Promise.resolve(null); };

        getSession().then(function (session) {
            if (session) {
                return SaintRomanAuth.apiFetch('/wishlist/merge', {
                    method: 'POST',
                    body: JSON.stringify({ visitor_id: visitorId }),
                }).catch(function () { return null; }).then(function () {
                    return SaintRomanAuth.apiFetch('/wishlist').then(function (json) {
                        var wishlist = (json && json.wishlist) || [];
                        var wishlisted = wishlist.some(function (item) { return item.id === product.id; });
                        setWishlistState(btn, wishlisted);
                    });
                });
            }

            return fetch(API_BASE + '/wishlist?visitor_id=' + encodeURIComponent(visitorId))
                .then(function (res) { return res.ok ? res.json() : { wishlist: [] }; })
                .then(function (json) {
                    var wishlist = (json && json.wishlist) || [];
                    var wishlisted = wishlist.some(function (item) { return item.id === product.id; });
                    setWishlistState(btn, wishlisted);
                })
                .catch(function () { /* ignore */ });
        });

        btn.addEventListener('click', function (e) {
            e.preventDefault();

            getSession().then(function (session) {
                var isRemoving = btn.classList.contains('active');
                if (session) {
                    if (isRemoving) {
                        SaintRomanAuth.apiFetch('/wishlist/' + product.id, { method: 'DELETE' }).then(function (json) {
                            if (!json || !json.success) return;
                            setWishlistState(btn, false);
                            showToast('Removed from wishlist');
                        });
                    } else {
                        SaintRomanAuth.apiFetch('/wishlist', {
                            method: 'POST',
                            body: JSON.stringify({ product_id: product.id }),
                        }).then(function (json) {
                            if (!json || !json.success) return;
                            setWishlistState(btn, true);
                            showToast('Added to wishlist');
                        });
                    }
                    return;
                }

                // Guest wishlist fallback via visitor_id
                if (isRemoving) {
                    fetch(API_BASE + '/wishlist/' + encodeURIComponent(product.id) + '?visitor_id=' + encodeURIComponent(visitorId), {
                        method: 'DELETE',
                    })
                        .then(function (res) { return res.json(); })
                        .then(function (json) {
                            if (!json || !json.success) return;
                            setWishlistState(btn, false);
                            showToast('Removed from wishlist');
                        });
                } else {
                    fetch(API_BASE + '/wishlist', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            visitor_id: visitorId,
                            product_id: product.id,
                            variant_id: selectedVariant ? selectedVariant.id : null,
                        }),
                    })
                        .then(function (res) { return res.json(); })
                        .then(function (json) {
                            if (!json || !json.success) return;
                            setWishlistState(btn, true);
                            showToast('Added to wishlist');
                        });
                }
            });
        });
    }

    // ─── Compare button ─────────────────────────────────────────────────
    //
    // Client-side only (js/saint-roman-compare.js, localStorage) — no backend. compare.html (js/
    // compare-page-dynamic.js) is where the list is actually viewed — the toasts below link there.
    var VIEW_COMPARE_LINK = ' <a href="compare.html">View compare</a>';

    function setCompareState(btn, active) {
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-label', active ? 'Remove from compare' : 'Add to compare');
    }

    function initCompareButton(product) {
        var btn = document.getElementById('product-compare-btn');
        if (!btn || typeof SaintRomanCompare === 'undefined') return;

        setCompareState(btn, SaintRomanCompare.has(product.id));

        btn.addEventListener('click', function (e) {
            e.preventDefault();

            if (SaintRomanCompare.has(product.id)) {
                SaintRomanCompare.remove(product.id);
                setCompareState(btn, false);
                showToast('Removed from compare' + VIEW_COMPARE_LINK);
                return;
            }

            var result = SaintRomanCompare.add({
                id: product.id,
                slug: product.slug,
                name: product.name,
                image: product.image_url || '',
                price: product.base_price,
            });

            if (result.added) {
                setCompareState(btn, true);
                showToast('Added to compare' + VIEW_COMPARE_LINK);
            } else if (result.reason === 'full') {
                showToast('Remove an item to compare more (max ' + SaintRomanCompare.MAX + ')' + VIEW_COMPARE_LINK);
            }
        });
    }

    // Submits to POST /api/public/products/:slug/reviews (server/routes/public.js), which
    // publishes immediately (is_published: true) — it counts toward the rating/count right away
    // and shows up in the admin's Reviews panel too, where an admin can still edit/disable/delete
    // it afterward. On success, re-fetches the product so the badge and review list update in
    // place without a page reload. Previously this form had no submit handler at all, so clicking
    // "Submit Message" fell through to the browser's native POST to action="#" and crashed with
    // "Cannot POST /".
    function initReviewForm() {
        var form = document.getElementById('reviewForm');
        if (!form) return;
        var msg = document.getElementById('msgSubmit');
        var submitBtn = form.querySelector('button[type="submit"]');

        function showMsg(success, text) {
            if (!msg) return;
            msg.classList.remove('hidden');
            msg.classList.remove(success ? 'text-danger' : 'text-success');
            msg.classList.add('h4', success ? 'text-success' : 'text-danger');
            msg.textContent = text;
        }

        form.addEventListener('submit', function (event) {
            event.preventDefault();
            if (!form.reportValidity()) return;
            if (!slug) return;

            var payload = {
                author_name: form.querySelector('#name').value.trim(),
                rating: Number(form.querySelector('#reviewRating').value),
                body: form.querySelector('#review').value.trim(),
                email: form.querySelector('#email').value.trim() || undefined,
            };

            submitBtn.disabled = true;
            fetch(API_BASE + '/products/' + encodeURIComponent(slug) + '/reviews', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            })
                .then(function (res) {
                    if (!res.ok) throw new Error('Failed to submit review');
                    showMsg(true, 'Thanks for your review!');
                    form.reset();
                    return fetch(API_BASE + '/products/' + encodeURIComponent(slug));
                })
                .then(function (res) { return res && res.ok ? res.json() : null; })
                .then(function (data) {
                    if (data && data.product) {
                        currentProduct = data.product;
                        renderReviews(data.product);
                    }
                })
                .catch(function () {
                    showMsg(false, 'Something went wrong submitting your review. Please try again.');
                })
                .finally(function () {
                    submitBtn.disabled = false;
                });
        });
    }
    initReviewForm();

    if (!slug) return;

    fetch(API_BASE + '/products/' + encodeURIComponent(slug))
        .then(function (res) {
            if (!res.ok) throw new Error('Product not found');
            return res.json();
        })
        .then(function (data) {
            var product = data.product;
            currentProduct = product;

            var price = EllroaCurrency.format(product.base_price);
            var compareAt = product.compare_at_price
                ? '<sub>' + EllroaCurrency.format(product.compare_at_price) + '</sub>'
                : '';

            document.title = product.name + ' | Saint Roman';
            document.getElementById('product-breadcrumb').textContent = product.name;
            document.getElementById('product-title').textContent = product.name;
            document.getElementById('product-category').textContent = product.category ? product.category.name : '';

            // Breadcrumb's middle crumb: the real category ("Home / Women's Fashion / <product>"),
            // matching the category-aware breadcrumb products.html already shows — instead of a
            // generic "Products" link that was the same for every product regardless of category.
            var categoryCrumb = document.getElementById('product-breadcrumb-category');
            if (categoryCrumb && product.category) {
                categoryCrumb.textContent = product.category.name;
                categoryCrumb.href = '/category/' + encodeURIComponent(product.category.slug);
            }
            // products.short_description (server/supabase/phase19_product_short_description.sql) —
            // a separate, shorter field the admin writes for this one spot, kept apart from
            // products.description (the full text in the "Product Description" tab below) so the
            // two never repeat the same wording.
            document.getElementById('product-description').textContent = product.short_description || '';
            document.getElementById('product-price').innerHTML = price + ' ' + compareAt;
            document.getElementById('product-sku').textContent = product.slug;
            document.getElementById('product-categories-detail').textContent = product.category ? product.category.name : 'Uncategorized';

            renderImages(product);
            renderVariantPicker(product);
            renderDescriptionTab(product);
            renderAdditionalInfo(product);
            renderReviews(product);
            loadRelatedProducts(product);
            initWishlistButton(product);
            initCompareButton(product);
            recordRecentlyViewed(product);
        })
        .catch(function () {
            document.getElementById('product-title').textContent = 'Product not found';
            document.getElementById('product-description').textContent = 'This product could not be found.';
            var relatedSection = document.querySelector('.related-products');
            if (relatedSection) relatedSection.style.display = 'none';
        });
})();
