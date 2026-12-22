import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { galleryImages, parseUsProduct, parseUsSearch, productAsinFrom, productImageUrl, takeCatalogRead } from '../src/amazon/us-catalog.ts';
import { isUsReadUrl } from '../src/amazon/us-session.ts';
import { ReadError } from '../src/profile.ts';

const price = (value: string, list = '') => `<div data-cy="price-recipe">
  <span class="a-price" data-a-color="base"><span class="a-offscreen">${value}</span><span aria-hidden="true">${value}</span></span>
  ${list ? `<span class="a-offscreen">List: ${list}</span><span class="a-price a-text-price" data-a-strike="true"><span class="a-offscreen">${list}</span></span>` : ''}
</div>`;

const card = ({ asin, title, value = '$10.00', classes = '', label = '', extra = '', prime = false, list = '', brand = '' }: {
  asin: string; title: string; value?: string; classes?: string; label?: string; extra?: string; prime?: boolean; list?: string; brand?: string;
}) => `<div role="listitem" data-asin="${asin}" data-component-type="s-search-result" class="s-result-item s-asin ${classes}">
  ${extra}
  <div data-cy="image-container"><img class="s-image" src="https://m.media-amazon.com/images/I/${asin}._AC_UY218_.jpg"
    srcset="https://m.media-amazon.com/images/I/${asin}._AC_UY218_.jpg 1x, https://m.media-amazon.com/images/I/${asin}._AC_UY436_QL65_.jpg 2x"></div>
  <div data-cy="title-recipe">${brand ? `<h2 class="a-size-mini s-line-clamp-1"><span>${brand}</span></h2>` : ''}<a><h2 aria-label="${label}${title}"><span>${title}</span></h2></a></div>
  <div data-cy="reviews-block"><span>4.7</span><a aria-label="4.7 out of 5 stars, rating details"><i><span class="a-icon-alt">4.7 out of 5 stars</span></i></a>
    <a aria-label="54,928 ratings"><span>(54.9K)</span></a><div><span>20K+ bought in past month</span></div></div>
  ${price(value, list)}
  <div data-cy="delivery-recipe"><div data-cy="delivery-block" class="udm-delivery-block">
    <div class="udm-badge-block">${prime ? '<i class="a-icon a-icon-prime" aria-label="Prime"></i>' : ''}</div>
    <div class="udm-primary-delivery-message">FREE delivery <span>Tomorrow, Dec 23</span></div>
    <div class="udm-secondary-delivery-message">Or fastest delivery <span>Today 5 PM - 8 PM</span></div>
  </div></div>
</div>`;

const searchPage = `
  ${card({ asin: 'B000000AD1', title: 'Ad by class', classes: 'AdHolder' })}
  ${card({ asin: 'B000000AD2', title: 'Ad by label', extra: '<a class="puis-label-popover puis-sponsored-label-text">Sponsored</a>' })}
  ${card({ asin: 'B000000AD3', title: 'Ad by heading', label: 'Sponsored Ad - ' })}
  ${card({ asin: 'B000000AD4', title: 'Ad by link', extra: '<a href="/sspa/click?spc=x">x</a>' })}
  ${card({ asin: 'B000000001', title: 'Organic controller', value: '$149.99', list: '$209.99', prime: true,
    extra: '<span class="a-badge"><span class="a-badge-text">Overall Pick</span></span>' })}
  ${card({ asin: 'B000000001', title: 'Organic controller' })}
  ${card({ asin: 'B000000002', title: 'Second organic', value: '$1,074.00', brand: 'GuliKit' })}
  <div data-asin="B000000003" class="s-carousel-card"><h2>Carousel item</h2></div>
  <div class="s-pagination-strip"><a class="s-pagination-next" href="/s?k=x&page=2">Next</a></div>`;

const offerRow = (index: number, caption: string, body: string) =>
  `<div data-buying-option-index="${index}"><div class="accordion-caption"><span>${caption}</span></div>${body}</div>`;
const delivery = (time: string, deliveryPrice: string, condition = '', program = '', cutoff = '') =>
  `<span data-csa-c-delivery-time="${time}" data-csa-c-delivery-price="${deliveryPrice}" data-csa-c-delivery-condition="${condition}"
    data-csa-c-delivery-cutoff="${cutoff}" data-csa-c-delivery-benefit-program-id="${program}">${deliveryPrice} delivery ${time}</span>`;
const sfsb = (ships: string, sold: string) =>
  `<div><span>Ships from:</span><span>${ships}</span></div><div><span>Sold by:</span><span>${sold}</span></div>`;

// Amazon's real form: a JSON string inside A.$.parseJSON('...'), with \' escapes and /images/W/ URLs.
const image = (id: string, size = '._SL1500_') => `https://m.media-amazon.com/images/W/MEDIAX_TEST-T4/images/I/${id}${size}.jpg`;
const gallery = `<script type="text/javascript">
  P.when('A').register("ImageBlockATF", function(A){ var data = {
    'asin' : 'B0BSYFB99D',
    'colorImages': { 'initial': A.$.parseJSON('[{"hiRes":"${image('61Main')}","large":"${image('31Main', '')}","variant":"MAIN","altText":"Box says \\'DualSense Edge\\' ] [ \\\\"quoted\\\\""},{"hiRes":null,"large":"${image('31Side', '')}","variant":"SIDE"},{"hiRes":"${image('61Main')}","variant":"PT02"},{"hiRes":"https://example.org/images/I/Elsewhere.jpg","variant":"PT03"}]')},
    'colorToAsin': {'initial': {}}
  }; });
</script>`;

const productPage = `
  ${gallery}
  <div id="centerCol"><span id="productTitle"> Example Edge Controller </span>
    <div id="averageCustomerReviews"><span class="a-icon-alt">4.6 out of 5 stars</span></div>
    <span id="acrCustomerReviewText">(8,801)</span></div>
  <div id="buybox">
    ${offerRow(0, 'Fast local', `<div id="corePrice_feature_div"><span class="a-price"><span class="a-offscreen">$199.00</span></span></div>
      ${delivery('Arrives in 55 minutes', 'FREE', 'on orders over $25', 'QUICK_COMMERCE_X')}
      ${delivery('Arrives in 55 minutes', 'FREE', 'on orders over $25', 'QUICK_COMMERCE_X', 'Order within 13 hrs')}
      ${delivery('Arrives in 55 minutes', 'FREE', 'on orders over $25', 'QUICK_COMMERCE_X')}
      <div id="cipInsideDeliveryBlock_feature_div">Deliver to Private Person - Secret City 99999</div>
      <div id="availability"><span class="primary-availability-message">Only 2 left in stock.<script type="a-state">{"isRobot":false}</script></span></div>
      ${sfsb('Local Store', 'Local Store')}`)}
    ${offerRow(1, 'Another way to buy', `<div id="corePrice_feature_div"><span class="a-price"><span class="a-offscreen">$199.00</span></span>
      <span class="a-price a-text-price"><span class="a-offscreen">$219.99</span></span></div>
      <i class="a-icon a-icon-prime"></i>
      ${delivery('3 hour', '$4.99', '', 'premiumSubSameDay')}${delivery('Today 5 PM - 8 PM', 'FREE', '', 'SUB_SAME_DAY_TODAY_PROGRAM')}
      ${sfsb('Amazon.com', 'Amazon.com')}`)}
  </div>`;

test('search drops every kind of sponsored card and reads organic results', { timeout: 20_000 }, async () => {
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage({ javaScriptEnabled: false });
    await page.setContent(searchPage);
    const result = await parseUsSearch(page);
    assert.equal(result.sponsoredExcluded, 4);
    assert.equal(result.hasNextPage, true);
    assert.deepEqual(result.results.map(row => row.asin), ['B000000001', 'B000000002']);
    assert.deepEqual(result.results[0], {
      asin: 'B000000001', title: 'Organic controller', brand: null, url: 'https://www.amazon.com/dp/B000000001',
      imageUrl: 'https://m.media-amazon.com/images/I/B000000001.jpg', priceMinor: 14999, listPriceMinor: 20999, currency: 'USD', prime: true, rating: 4.7, ratingCount: 54928,
      boughtPastMonth: '20K+ bought in past month', badge: 'Overall Pick',
      delivery: ['FREE delivery Tomorrow, Dec 23', 'Or fastest delivery Today 5 PM - 8 PM'],
    });
    assert.equal(result.results[1].priceMinor, 107400);
    assert.equal(result.results[1].title, 'Second organic');
    assert.equal(result.results[1].brand, 'GuliKit');
    assert.equal(result.results[1].prime, false);

    await page.setContent(searchPage.replace(/<div class="s-pagination-strip">.*<\/div>/, ''));
    assert.equal((await parseUsSearch(page)).hasNextPage, false);
  } finally {
    await browser.close();
  }
});

test('product page reads each offer and never the delivery location', { timeout: 20_000 }, async () => {
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage({ javaScriptEnabled: false });
    await page.setContent(productPage);
    const product = await parseUsProduct(page, 'B0BSYFB99D');
    assert.doesNotMatch(JSON.stringify(product), /Private Person|Secret City|99999/);
    assert.deepEqual({ ...product, observedAt: undefined }, {
      asin: 'B0BSYFB99D', title: 'Example Edge Controller', url: 'https://www.amazon.com/dp/B0BSYFB99D', currency: 'USD',
      images: [
        { url: 'https://m.media-amazon.com/images/I/61Main.jpg', variant: 'MAIN' },
        { url: 'https://m.media-amazon.com/images/I/31Side.jpg', variant: 'SIDE' },
      ],
      rating: 4.6, ratingCount: 8801, availability: 'Only 2 left in stock.', observedAt: undefined,
      offers: [{
        label: 'Fast local', priceMinor: 19900, listPriceMinor: null, prime: false, availability: 'Only 2 left in stock.',
        shipsFrom: 'Local Store', soldBy: 'Local Store',
        delivery: [{ time: 'Arrives in 55 minutes', priceMinor: 0, free: true, condition: 'on orders over $25', cutoff: 'Order within 13 hrs', program: 'QUICK_COMMERCE_X' }],
      }, {
        label: 'Another way to buy', priceMinor: 19900, listPriceMinor: 21999, prime: true, availability: null,
        shipsFrom: 'Amazon.com', soldBy: 'Amazon.com',
        delivery: [
          { time: '3 hour', priceMinor: 499, free: false, condition: null, cutoff: null, program: 'premiumSubSameDay' },
          { time: 'Today 5 PM - 8 PM', priceMinor: 0, free: true, condition: null, cutoff: null, program: 'SUB_SAME_DAY_TODAY_PROGRAM' },
        ],
      }],
    });

    await page.setContent(productPage.replace(gallery, `<div id="imgTagWrapperId"><img id="landingImage"
      src="https://m.media-amazon.com/images/I/41Land._AC_SX300_.jpg" data-old-hires="https://m.media-amazon.com/images/I/61Land._AC_SL1500_.jpg"
      data-a-dynamic-image="not json"></div>
      <div id="altImages"><ul><li class="a-spacing-small item itemNo0 imageThumbnail variant-MAIN"><img src="${image('31Thumb', '._SX38_SY50_CR,0,0,38,50_')}"></li>
      <li class="a-spacing-small item itemNo1 imageThumbnail variant-BACK"><img src="${image('41Back', '._SX38_SY50_CR,0,0,38,50_')}"></li>
      <li class="a-spacing-small item videoThumbnail"><img src="https://m.media-amazon.com/images/I/41Video._AC_US40_.jpg"></li></ul></div>`));
    assert.deepEqual((await parseUsProduct(page, 'B0BSYFB99D')).images, [
      { url: 'https://m.media-amazon.com/images/I/61Land.jpg', variant: 'MAIN' },
      { url: 'https://m.media-amazon.com/images/I/41Back.jpg', variant: 'BACK' },
    ]);

    await page.setContent('<div id="buybox"></div>');
    await assert.rejects(parseUsProduct(page, 'B0BSYFB99D'), new ReadError('unexpected_layout'));
  } finally {
    await browser.close();
  }
});

test('product input accepts ASINs and amazon.com product links only', () => {
  for (const [input, asin] of [
    ['B0BSYFB99D', 'B0BSYFB99D'],
    ['b0bsyfb99d', 'B0BSYFB99D'],
    ['https://www.amazon.com/dp/B0BSYFB99D', 'B0BSYFB99D'],
    ['https://www.amazon.com/PlayStation-DualSense-Edge/dp/B0BSYFB99D/ref=sr_1_4?keywords=x', 'B0BSYFB99D'],
    ['https://amazon.com/gp/product/B0BSYFB99D?th=1', 'B0BSYFB99D'],
  ]) assert.equal(productAsinFrom(input), asin);
  for (const input of [
    'https://a.co/d/abc1234', 'http://www.amazon.com/dp/B0BSYFB99D', 'https://www.amazon.com.example.org/dp/B0BSYFB99D',
    'https://www.amazon.co.uk/dp/B0BSYFB99D', 'https://www.amazon.com/s?k=ps5', 'not a product',
  ]) assert.throws(() => productAsinFrom(input), new ReadError('invalid_product'));
});

test('catalog reads are limited per account', () => {
  const now = 1_000_000_000;
  for (let read = 0; read < 20; read++) takeCatalogRead('limit-test', now + read);
  assert.throws(() => takeCatalogRead('limit-test', now + 30), new ReadError('rate_limited'));
  takeCatalogRead('other-account', now + 30);
  takeCatalogRead('limit-test', now + 10 * 60_000 + 1);
});

test('catalog navigation allows only search and product pages', () => {
  for (const url of [
    'https://www.amazon.com/s?k=ps5+controller',
    'https://www.amazon.com/s?k=ps5+controller&page=2',
    'https://www.amazon.com/s?k=ps5+controller&page=20&ref=sr_pg_20',
    'https://www.amazon.com/dp/B0BSYFB99D',
    'https://www.amazon.com/dp/B0BSYFB99D?th=1&psc=1',
  ]) assert(isUsReadUrl(new URL(url)), url);
  for (const url of [
    'https://www.amazon.com/s',
    'https://www.amazon.com/s?k=a&k=b',
    'https://www.amazon.com/s?k=ps5&i=videogames',
    'https://www.amazon.com/s?k=ps5&page=1',
    'https://www.amazon.com/s?k=ps5&page=21',
    'https://www.amazon.com/s?k=ps5&page=2&page=3',
    'https://www.amazon.com/dp/B0BSYFB99D/ref=x?tag=other',
    'https://www.amazon.com/dp/b0bsyfb99d',
    'https://www.amazon.com/gp/cart/view.html',
    'https://www.amazon.com/sspa/click?spc=x',
  ]) assert(!isUsReadUrl(new URL(url)), url);
});

test('gallery data is read from a JSON literal or a parseJSON string', () => {
  assert.deepEqual(galleryImages(`'colorImages': { 'initial': [{"hiRes":"a]b","variant":"MAIN"}]}`), [{ hiRes: 'a]b', variant: 'MAIN' }]);
  assert.deepEqual(galleryImages(String.raw`'colorImages': { 'initial': A.$.parseJSON('[{"altText":"It\'s é","variant":"MAIN"}]')}`),
    [{ altText: "It's é", variant: 'MAIN' }]);
  for (const source of [null, `'colorImages': {}`, `'colorImages': { 'initial': A.$.parseJSON('[{"unterminated`, `'colorImages': { 'initial': [{bad json}]}`]) {
    assert.deepEqual(galleryImages(source), []);
  }
});

test('product image URLs are full size and only from Amazon image hosts', () => {
  assert.equal(productImageUrl('https://m.media-amazon.com/images/W/BW_MEDIAX_AVIF_1-T4/images/I/614v99L42vL._SL1500_.jpg'), 'https://m.media-amazon.com/images/I/614v99L42vL.jpg');
  assert.equal(productImageUrl('https://m.media-amazon.com/images/I/614v99L42vL._AC_AIweblab1392912,T4_SF1044,1044_PQ60_.jpg?aicid=detailPage-mediaBlock'), 'https://m.media-amazon.com/images/I/614v99L42vL.jpg');
  assert.equal(productImageUrl('https://m.media-amazon.com/images/I/71ab+cD-9L._AC_UY218_.jpg'), 'https://m.media-amazon.com/images/I/71ab+cD-9L.jpg');
  assert.equal(productImageUrl('https://m.media-amazon.com/images/I/61Main.jpg'), 'https://m.media-amazon.com/images/I/61Main.jpg');
  for (const value of ['http://m.media-amazon.com/images/I/a.jpg', 'https://example.org/images/I/a.jpg',
    'https://m.media-amazon.com/images/G/01/sprite.png', 'data:image/gif;base64,R0lGOD', null]) assert.equal(productImageUrl(value), null);
});
