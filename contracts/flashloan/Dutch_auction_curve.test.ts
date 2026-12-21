import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PRICE_SCALE,
  FlashloanDutchAuctionError,
  FlashloanDutchAuctionPricer,
} from './Dutch_auction_curve';
import { PauseSwitch } from './pause_switch';

describe('flashloan Dutch_auction_curve adapter (#1909)', () => {
  it('quotes settlement proceeds using the split Dutch auction curve schedule', () => {
    const pause = new PauseSwitch({ authorizedActors: ['guardian-1'] });
    const pricer = new FlashloanDutchAuctionPricer(pause);

    pricer.registerAuction('fl-auction-1', {
      startPrice: 20_000_000n,
      minPriceBps: 5_000,
      startTime: 1_000,
      durationSeconds: 100,
    });

    const quote = pricer.quoteSettlement({
      auctionId: 'fl-auction-1',
      collateralAmount: 100n,
      minProceeds: 150n,
      nowSeconds: 1_050,
      priceScale: DEFAULT_PRICE_SCALE,
    });
    expect(quote.stage.price).toBe(15_000_000n);
    expect(quote.proceeds).toBe(150n);
  });

  it('refuses quotes when paused, unknown, out of slippage bounds, or malformed', () => {
    const pause = new PauseSwitch({ authorizedActors: ['guardian-1'] });
    const pricer = new FlashloanDutchAuctionPricer(pause);

    pricer.registerAuction('fl-auction-2', {
      startPrice: 10_000_000n,
      minPriceBps: 5_000,
      startTime: 1_000,
      durationSeconds: 100,
    });

    expect(() =>
      pricer.quoteSettlement({
        auctionId: 'fl-auction-2',
        collateralAmount: 10n,
        minProceeds: 15n,
        nowSeconds: 1_100,
      }),
    ).toThrow(FlashloanDutchAuctionError);

    expect(() =>
      pricer.quoteSettlement({
        auctionId: 'missing',
        collateralAmount: 10n,
        minProceeds: 0n,
        nowSeconds: 1_000,
      }),
    ).toThrow(FlashloanDutchAuctionError);

    pause.pause('guardian-1', 1_010);
    expect(() =>
      pricer.quoteSettlement({
        auctionId: 'fl-auction-2',
        collateralAmount: 10n,
        minProceeds: 1n,
        nowSeconds: 1_010,
      }),
    ).toThrow(FlashloanDutchAuctionError);
  });
});
