// The programs a Jupiter route may invoke (docs/architecture.md §5): Jupiter's published list of the
// AMMs it routes through (GET https://lite-api.jup.ag/swap/v1/program-id-to-label, read on 30 November
// 2026, 112 programs, 111 kept), and the few shared programs AMMs take as accounts. A route account that is a
// program outside this list is refused before signing (the engine reads which route accounts are
// executable): Jupiter can only invoke a program it is handed. Recapture with the fixtures.
import { address, type Address } from '@solana/kit';

/**
 * Jupiter's AMMs, by program id, with Jupiter's label. Left out: SPL Token Swap ("Token Swap"), the
 * program Fade Swap's devnet pool runs on, so a mainnet bundle never names a devnet-only id
 * (scripts/check-bundle.mjs); a route through it is refused.
 */
export const JUPITER_AMMS: Readonly<Record<string, string>> = {
  "DEXYosS6oEGvk8uCDayvwEZz4qEyDJRf9nFgYCaqPMTm": "1DEX",
  "AMM55ShdkoGRB5jVYPjWziwk8m5MpwyDgsMWHaMSQWH6": "Aldrin",
  "CURVGoZn8zycx6FXwwevgBTB2gVvdbGTEpvMJDbgs2t4": "Aldrin V2",
  "ALPHAQmeA7bjrVuccPsYPiCvsi428SNwte66Srvs4pHA": "AlphaQ",
  "AQU1FRd7papthgdrwPTTq5JacJh8YtwEXaBfKU3bTz45": "Aquifer",
  "Archer8kgiavM61GyusMzaaS2ft5sALtNsD1HxkUPMhy": "Archer",
  "B72M6nyCLFgWiJtAN4naUTminMiTmyGcEqQHXwVeRdht": "BinaryFi",
  "BiSoNHVpsVZW2F7rx2eQ59yQwKxzU5NvBcmKshCSUypi": "BisonFi",
  "2DNbzPochEcyCcWMbL4d9S3u9QqQEj5bbe6cSZFvKsbh": "BisonFi Predict",
  "BSwp6bEBihVLdqJRKGgzjcGLHkcTuzmSo1TQkHepzH8p": "Bonkswap",
  "boop8hVGQGqehUK2iVEMEnMrL5RbjywRzHKBmBE7ry4": "Boop.fun",
  "REALQqNEomY6cQGZJUGwywTBD2UmDT32rZcNnfxQ5N2": "Byreal",
  "CarrotwivhMpDnm27EHmRLeQ683Z1PufuqEmBZvD282s": "Carrot",
  "CLMM9tUoggJu2wagPkkqs9eFG4BWhVBZWkP1qv3Sp7tR": "Crema",
  "H8W3ctz92svYg6mkn1UtGfu2aQr2fnUFHM1RhScEtQDt": "Cropper",
  "fUSioN9YKKSa3CUC2YUc4tPkHJ5Y6XW1yz8y6F7qWz9": "DefiTuna",
  "DNL1tgEj3nJovHw9jtyCCQD3arssCJzkmpDizknwzey4": "Denali",
  "DRVSpZ2YUYYKgZP8XtLhAGtT1zYSCKzeHfb4DgRnrgqD": "Deriverse",
  "DSwpgjMvXhtGn6BsbqmacdBZyfLj6jSWf3HJpdJtmg6N": "DexLab",
  "dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN": "Dynamic Bonding Curve",
  "FLiNTXPwppyoJabCoxc2uiiRygAHpmMXajiDXo2Ub1z": "Flint",
  "FLUX6xBayGxLX9UcimVRxXFMHH6q43mAbRvDzSpCsvfK": "Flux",
  "FLUXubRmkEi2q6K3Y9kBPg9248ggaZVsoSFhtJHSrm1X": "FluxBeam",
  "gatorLx9aC1e5ZWAXscv5QRKiLXnLPLXjftVc81h1Hr": "GatorSwap",
  "srAMMzfVHVAtgSJc8iH6CfKzuWuUTzLHVCE81QU1rgi": "Gavel",
  "goonuddtQRrWqqn5nFyczVKaie28f3kDkHWkHtURSLE": "GoonFi V2",
  "GAMMA7meSFWaBXF25oSUgmGRwaW6sCMFLmBNiMSdbHVT": "GooseFX GAMMA",
  "Gswppe6ERWKpUTXvRPfXdzHhiCyJvLadVvXGfdpBqcE1": "Guacswap",
  "HADRoNbLovyqhCsocfYQYB7QdfCAAinN9HTePvBCVDQ8": "Hadron",
  "HEAVENoP2qxoeuF8Dj2oT1GHEnu49U5mJYkdeC8BAX2o": "Heaven",
  "treaf4wWBBty3fHdyBpo35Mz84M8k3heKXmjmi9vFt5": "Helium Network",
  "HumaXepHnjaRCpjYTokxY4UtaJcmx41prQ8cxGmFC5fn": "Huma",
  "9H6tua7jkLhdm3w8BvgpTn5LZNU7g4ZynDmCiNN3q6Rp": "HumidiFi",
  "HYEXCHtHkBagdStcJCp3xbbb9B7sdMdWXFNj6mdsG4hn": "Hylo Exchange",
  "HyaB3W9q6XdA5xwpU4XnSZV94htfmbmqJXZcEbRaJutt": "Invariant",
  "jup3YeL8QhtSx1e253b2FDvsMNC87fDrgQZivbrndc9": "Jupiter Lend Earn",
  "fd3nMFYTQjX1yr5ER8u7tPdHJB7qt8RpDpNtLQX2Br5": "JupiterRfqV2",
  "jupZ4m2GqUCJ5iueMfzQf8khFfH31d4XAQt3RzCT9Vd": "JupLend AMM",
  "3TK9D8aoBFYjYZtKCjciPrVrRStsnvo7KmpcJqDavpaU": "Kipseli",
  "BQEJZUB4CzoT6UhRffoCkqCyqQNrCPCSGHcPEmsdbEsX": "LemmingsFi",
  "MSwapi3WhNKMUGm9YrxGhypgUEt7wYQH3ZgG32XoWzH": "M Swap",
  "MNFSTqtC93rEfYHB6hF82sKdZpUDFWkViLByLd1k1Ms": "Manifest",
  "MEME4gfGe6itEpxgM1xaBVmiFF5XuCTc4oVXUE5w56F": "MemeFun",
  "MERLuDFBMmsHnsBPZw2sDQZHvXFMwp8EdjudcU2HKky": "Mercurial",
  "FUTARELBfJfQ8RDGhg1wdhddq1odMAJUePHFuBYfUxKq": "MetaDAO",
  "Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB": "Meteora",
  "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG": "Meteora DAMM v2",
  "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo": "Meteora DLMM",
  "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n": "Meteora DLMM Pro",
  "MoonCVVNZFSYkqNXP6bxHLPL6QQJiMagDL3qcqUQTrG": "Moonit",
  "obriQD1zbpyLz95G5n7nJe6a4DPjpFwa5XYPoNm113y": "Obric V2",
  "HBVw6bZtcCaezhcBrmfyXBSBRWCdv72271xQ4GPvms2z": "Obsidian",
  "omnixgS8fnqHfCcTGKWj6JtKjzpJZ1Y5y9pyFkQDkYE": "Omnipair",
  "opnb2LAfJYbRMAHHvqjCwQxanZn7ReEHp1k81EohpZb": "OpenBook V2",
  "DjVE6JNiYqPL2QXyCUUh8rNjHrbz9hXHNYt99MQ59qw1": "Orca V1",
  "9W959DqEETiGZocYWCQPaJ6sBmUzgfxXfqGeTEdp3aQP": "Orca V2",
  "HpNfyc2Saw7RKkQd8nEL4khUcuPhQ7WwY1B2qjx8jxFq": "PancakeSwap",
  "PSwapMdSai8tjrEXcxFeQth87xC4rRsa4VA5mhGhXkP": "Penguin",
  "NUMERUNsFCP3kuNmWZuXtm1AaQCPj9uw6Guv2Ekoi5P": "Perena",
  "save8RQVPMWNTzU18t3GBvBkN9hT7jsGjiCQ28FpD9H": "Perena Star V2",
  "PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu": "Perps",
  "PhoeNiXZ8ByJGLkxNfZRnkUfjvmuYqLR89jjFHGqdXY": "Phoenix",
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P": "Pump.fun",
  "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA": "Pump.fun Amm",
  "QuaNtZsgYRe5Z9Bk4LZ4cTD9tbkVoyCNf1R2BN9bBDv": "Quantum",
  "QUayE6nexQWYNZAEqfN8FxoNwQDSu3CAzT2qq9J1ArG": "Quay",
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8": "Raydium",
  "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK": "Raydium CLMM",
  "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C": "Raydium CP",
  "LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj": "Raydium Launchlab",
  "riptK81hDxhe5pW5jSzSM9iRA8azgEgLJ4dXkPtBS7j": "Riptide",
  "runnrXXdsSRkdueCRYxKDvSWfv6nAnrG5dcM29qj1HA": "RunnerRodeo",
  "SSwpkEEcbUqx4vtoEByFjSkhKdCT862DNVb52nZg1UZ": "Saber",
  "DecZY86MU5Gj7kppfUCEmd4LbXXuyZH1yHaP2NTqdiZB": "Saber (Decimals)",
  "SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy": "Sanctum",
  "stkitrT1Uoy18Dk1fTrgPw8W6MVzoCfYoAFT4MLsmhq": "Sanctum",
  "SP12tWFxD9oJsVWNavTTBZvMbA6gkAmxtVgxdqvyvhY": "Sanctum",
  "SPMBzsVUuoHA4Jm6KunbsotaahvVikZs1JyTW6iJvbn": "Sanctum",
  "5ocnV1qiCgaQR8Jb8xWnVbApfaygJ8tNoZfgPwsgx9kx": "Sanctum Infinity",
  "pegVkBpfR9GFi5Jaa9YXAHACyM9CzCNvhc5bf8GWNyW": "Sanctum Prop S",
  "un27kVAKYscfzvrkNeYkNZ74tW9o4txuArAweftjakw": "Sanctum Reserve V2",
  "so1f7APRw5pJ5iNJrM9g5X9tQgXzk8kMUnXxDNdt99b": "Sanctum SOLS",
  "SSwapUtytfBdBn1b9NUGG6foMVPtcWgpRU32HToDUZr": "Saros",
  "1qbkdrr3z4ryLA7pZykqxvxWPoeifcVKo6ZG9CfkvVE": "Saros DLMM",
  "SCALEwAvEK5gtkdHiFzXfPgtk2YwJxPDzaV3aDmR7tA": "Scale Amm",
  "SCALEWoRSpVZpMRqHEcDfNvBh3nUSe34jDr9r689gLa": "Scale Vmm",
  "ojh19ojaKduoJZuaJADhcVGp4xt1TcdAvZmpVsCorch": "Scorch",
  "endoLNCKTqDn8gSVnN2hDdpgACUPWHZTwoYnnMybpAT": "Solayer",
  "SoLFiHG9TfgtdUXUjWAxi3LtvYuFyDLVhBWxdMZxyCe": "SolFi",
  "SV2EYYJyRz2YhfXwXnhNAevDEui5Q6yrfyo13WtupPF": "SolFi V2",
  "6dMXqGZ3ga2dikrYS9ovDXgHGh5RUsb2RTUj6hrQXhk6": "Stabble CLMM",
  "swapNyd8XiQwJ6ianp9snpu4brUqFxadzvHebnAXjJZ": "Stabble Stable Swap",
  "swapFpHZwjELNnjvThjajtiVmkz3yPQEHjLtka2fwHW": "Stabble Weighted Swap",
  "ghosty4ZU1Qk1HN7Ymz4pZ15QfspzJZgSYFkdKN6ZLK": "Stableswap",
  "Dooar9JkhdZ7J3LHN3A7YCuoGRUggXhQaG4kijfLGU2j": "StepN",
  "9VX8EKBg6vM6tA68xaDsPkbrx26XConZjkQmhVApUptc": "TaurusFi",
  "TessVdML9pBGgG9yGks7o4HewRaXVAMuoVj4x83GLQH": "TesseraV",
  "43fZGRtmEsP7ExnJE1dbTbNjaP1ncvVmMPusSeksWGEj": "The Fantastical Finance Factory",
  "5JsSAL3kJDUWD4ZveYXYZmgm1eVqueesTZVdAvtZg8cR": "The Fantastical Finance Factory",
  "5uawA6ehYTu69Ggvm3LSK84qFawPKxbWgfngwj15NRJ": "The Fantastical Finance Factory Vault",
  "CiQPQrmQh6BPhb9k7dFnsEs5gKPgdrvNKFc5xie5xVGd": "The Fantastical Finance Factory Vault",
  "8ZoPDsvLWXthQaZz6aJJEWNFBZKk2ePuygi6LHT7F7Hh": "Trench",
  "CURVEmPpijXDTNdqrA9PGP1io2rkgiVXH26xdXVGLLfz": "Trends",
  "2rU1oCHtQ7WJUvy15tKtFvxdYNNSc3id7AzUcjeFSddo": "VaultLiquidUnstake",
  "5U3EU2ubXtK84QcRjWVmYt9RaDyA8gKxdUrPFXmZyaki": "Virtuals",
  "vVoLTRjQmtFpiYoegx285Ze4gsLJ8ZxgFKVcuvmG1a8": "Voltr",
  "FW6zUqn4iKRaeopwwhwsquTY6ABWLLgjxtrC3VPnaWBf": "WhaleStreet",
  "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc": "Whirlpool",
  "WooFif76YGRNjk1pA8wCsN67aQsD9f9iLsz4NcJ1AVb": "Woofi",
  "StaKE6XNKVVhG8Qu9hDJBqCW3eRe7MDGLz17nJZetLT": "XOrca",
  "ZERor4xhbUycZ6gb9ntrhqscUcZmAbQDjEAtCf4hbZY": "ZeroFi",
};

/**
 * Shared programs a route names as accounts: SPL Token (every AMM), Memo (Whirlpool v2 and others),
 * System (AMMs that create a per-user account, such as Manifest's seat) and Jupiter itself (its
 * placeholder for an absent optional account). Not Token-2022, Stake or any loader.
 */
export const SHARED_ROUTE_PROGRAMS: readonly Address[] = [
  address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
  address('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'),
  address('11111111111111111111111111111111'),
  address('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'),
];

/**
 * Programs the recorded routes invoke that Jupiter's list does not name (fixtures/route-programs.json,
 * read on mainnet on 30 November 2026): Scorch's swap program, beside its listed one.
 */
export const RECORDED_ROUTE_PROGRAMS: readonly Address[] = [address('SCoRcH8c2dpjvcJD6FiPbCSQyQgu3PcUAWj2Xxx3mqn')];

/**
 * Programs a listed AMM invokes in turn, from recorded routes (fixtures/route-programs.json). Not
 * AMMs: no route rent is counted for accounts they own.
 * - Meteora's dynamic vault (`24Uqj9…`), which Meteora DAMM v1 (`Eo7WjK…`) calls to move tokens in
 *   and out of its pool's vaults. Not a generic router: it moves tokens only between its own
 *   vaults and the accounts the pool hands it. Upgradeable by Meteora, a third party, like every
 *   AMM on Jupiter's list.
 * - Jupiter Lend's Liquidity layer (`jupeiU…`) and Oracle (`jupnw4…`), which JupLend AMM
 *   (`jupZ4m…`, on Jupiter's list) invokes: its pools sit on the Liquidity layer and are priced by
 *   the Oracle (fixtures/m4, JLP to USDC at 5,000 USD). Both named as Jupiter Lend's own programs
 *   by Jupiter: https://developers.jup.ag/docs/lend/program-addresses (Liquidity, Oracle),
 *   https://developers.jup.ag/docs/lend/dex (the AMM's Liquidity Layer and Oracle) and the
 *   program table of https://github.com/jup-ag/jupiter-lend (`liquidity`, `oracle`), read on
 *   7 December 2026. Upgradeable by Jupiter, like Jupiter Lend Earn and JupLend AMM.
 */
export const AMM_CPI_PROGRAMS: readonly Address[] = [
  address('24Uqj9JCLxUeoC3hGfh5W3s9FM9uCHDS2SG3LYwBpyTi'),
  address('jupeiUmn818Jg1ekPURTpr4mFo29p46vygyykFJ3wZC'),
  address('jupnw4B6Eqs7ft6rxpzYLJZYSnrpRgPcr589n5Kv4oc'),
];

/**
 * Token-2022, which CLMM-style AMMs (Raydium CLMM, Byreal) take as an account whatever the mints
 * (the recorded authority build names it), and the program of a Token-2022 side since 14 December
 * 2026. Allowed only under an ephemeral swap authority: the swap's two token programs are pinned to
 * each side's program as the engine read its mint on chain (SPL Token when not read), no other
 * Token-2022 account of the buyer's can be reached, and a transfer hook's program would still have
 * to be on the lists here (the mint policy refuses a hook first).
 */
export const AUTHORITY_ONLY_ROUTE_PROGRAMS: readonly Address[] = [address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb')];

/** Every program a route may invoke. */
export const ROUTE_PROGRAMS: ReadonlySet<string> = new Set([...Object.keys(JUPITER_AMMS), ...RECORDED_ROUTE_PROGRAMS, ...AMM_CPI_PROGRAMS, ...SHARED_ROUTE_PROGRAMS]);

/** Programs that must never appear among a route's accounts, whatever the lists above say. */
export const NEVER_IN_ROUTE: readonly Address[] = [
  address('Stake11111111111111111111111111111111111111'),
  address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'),
  address('BPFLoaderUpgradeab1e11111111111111111111111'),
  address('Vote111111111111111111111111111111111111111'),
  address('AddressLookupTab1e1111111111111111111111111'),
  address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'),
];
