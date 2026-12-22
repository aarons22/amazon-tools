import type { Page } from 'playwright';
import { ReadError } from '../profile.ts';
import { asinPattern } from './us-order-history.ts';
import { usdMinor } from './us-money.ts';

export const searchPageLimit = 20;
const catalogReadsPerWindow = 20;
const catalogWindowMs = 10 * 60_000;
const catalogReads = new Map<string, number[]>();

// Search and product pages are what Amazon guards most closely, so keep each account to a
// human pace and report the limit instead of retrying.
export function takeCatalogRead(alias: string, now = Date.now()) {
  const recent = (catalogReads.get(alias) ?? []).filter(time => time > now - catalogWindowMs);
  if (recent.length >= catalogReadsPerWindow) throw new ReadError('rate_limited');
  recent.push(now);
  catalogReads.set(alias, recent);
}

// An ASIN, or an amazon.com product link such as /dp/<ASIN>, /<title>/dp/<ASIN> or /gp/product/<ASIN>.
export function productAsinFrom(value: string) {
  const trimmed = value.trim();
  if (asinPattern.test(trimmed.toUpperCase())) return trimmed.toUpperCase();
  const url = URL.parse(trimmed);
  if (!url || url.protocol !== 'https:' || !/^(www\.|smile\.)?amazon\.com$/.test(url.hostname)) {
    throw new ReadError('invalid_product');
  }
  const asin = /\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Za-z0-9]{10})(?:\/|$)/.exec(url.pathname)?.[1]?.toUpperCase();
  if (!asin || !asinPattern.test(asin)) throw new ReadError('invalid_product');
  return asin;
}

const clean = (value: string | null | undefined) => value?.replace(/\s+/g, ' ').trim() || null;

const imageHosts = new Set(['m.media-amazon.com', 'images-na.ssl-images-amazon.com']);

// Full-size URL for an Amazon product image. Size modifiers such as "._AC_UY218_" are removed,
// so https://m.media-amazon.com/images/I/71abc._AC_UY218_.jpg becomes .../I/71abc.jpg.
export function productImageUrl(value: string | null | undefined) {
  const url = value ? URL.parse(value.trim()) : null;
  if (!url || url.protocol !== 'https:' || !imageHosts.has(url.hostname)) return null;
  const match = /^\/images\/I\/([A-Za-z0-9+%-]+)(?:\.[^/]*)?\.(jpg|jpeg|png|gif|webp)$/i.exec(url.pathname);
  return match ? `https://${url.hostname}/images/I/${match[1]}.${match[2].toLowerCase()}` : null;
}

function money(value: string | null) {
  if (!value) return null;
  try {
    return usdMinor(value);
  } catch {
    return null;
  }
}

function rating(value: string | null) {
  const match = /^(\d(?:\.\d)?) out of 5 stars/.exec(value ?? '');
  return match ? Number(match[1]) : null;
}

function count(value: string | null) {
  const match = /([\d,]+)/.exec(value ?? '');
  return match ? Number(match[1].replaceAll(',', '')) : null;
}

// Read one search results page. Sponsored cards are dropped and counted, never returned.
export async function parseUsSearch(page: Page) {
  const raw = await page.evaluate(() => {
    const text = (element: Element | null | undefined) => element?.textContent?.replace(/\s+/g, ' ').trim() || null;
    const cards = Array.from(document.querySelectorAll('[data-component-type="s-search-result"]'));
    return {
      cards: cards.map(card => {
        const heading = card.querySelector('[data-cy="title-recipe"] h2') ?? card.querySelector('h2');
        const reviews = card.querySelector('[data-cy="reviews-block"]');
        const price = card.querySelector('[data-cy="price-recipe"]') ?? card;
        const delivery = card.querySelector('[data-cy="delivery-block"]');
        return {
          asin: card.getAttribute('data-asin'),
          sponsored: card.classList.contains('AdHolder') ||
            !!card.querySelector('.puis-sponsored-label-text, .s-sponsored-label-text, [data-component-type="sp-sponsored-result"], a[href*="/sspa/click"]') ||
            /^Sponsored\b/i.test(heading?.getAttribute('aria-label') ?? ''),
          title: text(heading),
          price: text(price.querySelector('.a-price:not(.a-text-price) .a-offscreen')),
          listPrice: text(price.querySelector('.a-price.a-text-price .a-offscreen')),
          rating: text(reviews?.querySelector('.a-icon-alt')),
          ratingCount: reviews?.querySelector('a[aria-label$=" ratings"], a[aria-label$=" rating"]')?.getAttribute('aria-label') ?? null,
          bought: Array.from(reviews?.querySelectorAll('span') ?? []).map(text).find(value => /bought in past/.test(value ?? '')) ?? null,
          badge: text(card.querySelector('.a-badge-text')),
          image: (() => {
            const image = card.querySelector('img.s-image');
            const largest = image?.getAttribute('srcset')?.split(',').map(entry => entry.trim().split(/\s+/)[0]).at(-1);
            return largest || image?.getAttribute('src') || null;
          })(),
          prime: !!delivery?.querySelector('.a-icon-prime'),
          delivery: delivery
            ? Array.from(delivery.querySelectorAll('[class*="-delivery-message"]')).map(text)
            : [text(card.querySelector('[data-cy="delivery-recipe"]'))],
        };
      }),
      nextHref: document.querySelector('a.s-pagination-next')?.getAttribute('href') ?? null,
    };
  });
  const seen = new Set<string>();
  let sponsored = 0;
  const results = [];
  for (const card of raw.cards) {
    if (!card.asin || !asinPattern.test(card.asin)) continue;
    if (card.sponsored) {
      sponsored++;
      continue;
    }
    if (seen.has(card.asin) || !card.title) continue;
    seen.add(card.asin);
    results.push({
      asin: card.asin,
      title: card.title,
      url: 'https://www.amazon.com/dp/' + card.asin,
      imageUrl: productImageUrl(card.image),
      priceMinor: money(card.price),
      listPriceMinor: money(card.listPrice),
      currency: 'USD',
      prime: card.prime,
      rating: rating(card.rating),
      ratingCount: count(card.ratingCount),
      boughtPastMonth: clean(card.bought),
      badge: clean(card.badge),
      delivery: card.delivery.map(clean).filter((line): line is string => !!line && !/^Deliver to\b/.test(line)),
    });
  }
  return { results, sponsoredExcluded: sponsored, hasNextPage: raw.nextHref !== null };
}

// Read one product page: title, rating and each buying option in the buy box. The delivery
// location ("Deliver to <name> - <city> <ZIP>") is never read.
export async function parseUsProduct(page: Page, asin: string) {
  const raw = await page.evaluate(() => {
    const text = (element: Element | null | undefined) => element?.textContent?.replace(/\s+/g, ' ').trim() || null;
    const after = (root: Element, label: string) => {
      const node = Array.from(root.querySelectorAll('span, div')).find(element =>
        element.children.length === 0 && text(element) === label);
      return text(node?.nextElementSibling);
    };
    const buybox = document.querySelector('#buybox') ?? document.querySelector('#rightCol');
    const rows = buybox ? Array.from(buybox.querySelectorAll('[data-buying-option-index]')) : [];
    const offers = (rows.length ? rows : buybox ? [buybox] : []).map(row => ({
      label: text(row.querySelector('.accordion-caption')),
      price: text(row.querySelector('#corePrice_feature_div .a-price:not(.a-text-price) .a-offscreen, #corePriceDisplay_desktop_feature_div .a-price:not(.a-text-price) .a-offscreen')),
      listPrice: text(row.querySelector('#corePriceDisplay_desktop_feature_div .a-price.a-text-price .a-offscreen, #corePrice_feature_div .a-price.a-text-price .a-offscreen')),
      prime: !!row.querySelector('#primeBadgeAndShippingMessageAbbreviated_feature_div .a-icon-prime, i.a-icon-prime'),
      delivery: Array.from(row.querySelectorAll('[data-csa-c-delivery-time]')).map(node => ({
        time: node.getAttribute('data-csa-c-delivery-time'),
        price: node.getAttribute('data-csa-c-delivery-price'),
        condition: node.getAttribute('data-csa-c-delivery-condition'),
        cutoff: node.getAttribute('data-csa-c-delivery-cutoff'),
        program: node.getAttribute('data-csa-c-delivery-benefit-program-id'),
      })),
      availability: text(row.querySelector('#availability .primary-availability-message, #availability')),
      shipsFrom: after(row, 'Ships from:'),
      soldBy: after(row, 'Sold by:'),
    }));
    // The gallery is JSON in an inline script; with JavaScript off it is read as text, never run.
    let gallery: unknown = null;
    for (const script of Array.from(document.querySelectorAll('script'))) {
      const source = script.textContent ?? '';
      const key = source.indexOf("'colorImages'");
      const start = key < 0 ? -1 : source.indexOf('[', source.indexOf("'initial'", key));
      if (start < 0) continue;
      let depth = 0;
      let inString = false;
      for (let index = start; index < source.length; index++) {
        const character = source[index];
        if (inString) {
          if (character === '\\') index++;
          else if (character === '"') inString = false;
        } else if (character === '"') inString = true;
        else if (character === '[') depth++;
        else if (character === ']' && --depth === 0) {
          try { gallery = JSON.parse(source.slice(start, index + 1)); } catch { gallery = null; }
          break;
        }
      }
      if (gallery) break;
    }
    const landing = document.querySelector('#landingImage, #imgBlkFront');
    return {
      gallery,
      landingImages: [landing?.getAttribute('data-old-hires'),
        ...(() => {
          try { return Object.keys(JSON.parse(landing?.getAttribute('data-a-dynamic-image') || '{}')); } catch { return []; }
        })(), landing?.getAttribute('src')],
      thumbnails: Array.from(document.querySelectorAll('#altImages li.imageThumbnail img, #altImages li.item:not(.videoThumbnail):not(.videoBlockIngress) img'))
        .map(image => image.getAttribute('src')),
      title: text(document.querySelector('#productTitle')),
      rating: text(document.querySelector('#averageCustomerReviews .a-icon-alt')),
      ratingCount: text(document.querySelector('#acrCustomerReviewText')),
      availability: text(document.querySelector('#availability .primary-availability-message, #availability')),
      offers,
    };
  });
  if (!raw.title) throw new ReadError('unexpected_layout');
  const offers = raw.offers.map(offer => {
    const delivery = new Map<string, { time: string; priceMinor: number | null; free: boolean; condition: string | null; cutoff: string | null; program: string | null }>();
    for (const option of offer.delivery) {
      const time = clean(option.time);
      if (!time) continue;
      const free = clean(option.price) === 'FREE';
      const entry = {
        time, priceMinor: free ? 0 : money(clean(option.price)), free,
        condition: clean(option.condition), cutoff: clean(option.cutoff), program: clean(option.program),
      };
      delivery.set(JSON.stringify(entry), entry);
    }
    return {
      label: clean(offer.label),
      priceMinor: money(offer.price),
      listPriceMinor: money(offer.listPrice),
      prime: offer.prime,
      availability: clean(offer.availability),
      shipsFrom: clean(offer.shipsFrom),
      soldBy: clean(offer.soldBy),
      delivery: [...delivery.values()],
    };
  }).filter(offer => offer.priceMinor !== null || offer.delivery.length || offer.availability);
  return {
    asin,
    title: raw.title,
    url: 'https://www.amazon.com/dp/' + asin,
    images: productImages(raw.gallery, raw.landingImages, raw.thumbnails),
    currency: 'USD',
    rating: rating(raw.rating),
    ratingCount: count(raw.ratingCount),
    availability: clean(raw.availability),
    offers,
    observedAt: new Date().toISOString(),
  };
}

// Gallery images in page order, main image first. Falls back to the main image and the
// thumbnail strip when the gallery script is missing.
function productImages(gallery: unknown, landing: (string | null | undefined)[], thumbnails: (string | null)[]) {
  const images = new Map<string, { url: string; variant: string | null }>();
  const add = (value: unknown, variant: unknown) => {
    const url = productImageUrl(typeof value === 'string' ? value : null);
    if (url && !images.has(url)) images.set(url, { url, variant: typeof variant === 'string' ? variant : null });
  };
  if (Array.isArray(gallery)) {
    for (const entry of gallery) {
      if (entry && typeof entry === 'object') {
        const image = entry as Record<string, unknown>;
        add(image.hiRes ?? image.large, image.variant);
      }
    }
  }
  if (!images.size) {
    for (const value of landing) add(value, 'MAIN');
    for (const value of thumbnails) add(value, null);
  }
  return [...images.values()];
}
