import { useEffect, useState } from 'react';
import { money } from '../format';
import { SHOW_POINTS } from '../features';
import { pointsText } from '../engine/points';
import { Sheet } from './Sheet';
import { renderShareCard, type ShareCardData } from './shareCard';

/** The post's line: a swap that came back says its USDC; otherwise its points, the figure from Fade's index. */
export const shareLine = ({ rewardUsdc, points }: { rewardUsdc: number; points: string | null }): string =>
  !SHOW_POINTS || rewardUsdc > 0 || points === null ? `My swap was rewarded: ${money(rewardUsdc)} USDC on Fade Swap.` : `My swap earned ${pointsText(points)} points on Fade Swap.`;

export const shareOnX = (data: { rewardUsdc: number; points: string | null }) => {
  const line = shareLine(data);
  const text = `${line}\n${window.location.origin}/`;
  window.open(`https://x.com/intent/post?text=${encodeURIComponent(text)}`, '_blank', 'noopener,noreferrer');
};

interface Card {
  file: File;
  url: string;
  data: ShareCardData;
}

const makeCard = async (data: ShareCardData, name: string): Promise<Card> => {
  const blob = await renderShareCard(data);
  return { file: new File([blob], `fade-swap-${name}.png`, { type: 'image/png' }), url: URL.createObjectURL(blob), data };
};

const canShareFile = (file: File) => typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] });

const ShareCardSheet = ({ card, onClose }: { card: Card; onClose: () => void }) => {
  const share = () => navigator.share({ files: [card.file] }).catch(() => undefined);
  return (
    <Sheet title="Share card" onClose={onClose}>
      <img className="share-card-preview" src={card.url} alt={`Your share card: ${!SHOW_POINTS || card.data.rewardUsdc > 0 ? 'your swap was rewarded' : 'the points your swap earned'}, with the amount and a QR code to the transaction`} width="1200" height="675" />
      <div className="share-card-actions">
        {canShareFile(card.file) && (
          <button className="main-button" onClick={share}>
            Share card
          </button>
        )}
        <a className="secondary-button" href={card.url} download={card.file.name}>
          Save card
        </a>
      </div>
      <button className="secondary-button share-x" onClick={() => shareOnX(card.data)}>
        Share on X
      </button>
    </Sheet>
  );
};

export const useShareCard = () => {
  const [card, setCard] = useState<Card | null>(null);
  const [making, setMaking] = useState(false);

  useEffect(() => {
    if (!card) return;
    return () => URL.revokeObjectURL(card.url);
  }, [card]);

  const open = async (data: ShareCardData, name: string) => {
    setMaking(true);
    try {
      setCard(await makeCard(data, name));
    } finally {
      setMaking(false);
    }
  };

  return { open, making, sheet: card && <ShareCardSheet card={card} onClose={() => setCard(null)} /> };
};
