import React, { useState, useEffect } from 'react';
import { formatZeroBalanceCountdown, isZeroBalanceExpired24h } from '../lib/dateUtils';

interface ZeroBalanceCountdownProps {
  contract: {
    id?: string;
    remainingBalance?: number;
    status?: string;
    startDate?: string;
    createdAt?: string | number;
    completedAt?: string | number;
  };
  isAr?: boolean;
  className?: string;
}

export const ZeroBalanceCountdown: React.FC<ZeroBalanceCountdownProps> = ({
  contract,
  isAr = true,
  className = "block text-[9px] sm:text-[10px] text-amber-600 dark:text-amber-400 font-extrabold mt-0.5 whitespace-normal"
}) => {
  const isZeroWindowCandidate = Boolean(
    contract &&
    ((Number(contract.remainingBalance) || 0) <= 0 || contract.status === 'completed') &&
    !isZeroBalanceExpired24h(contract)
  );

  const [text, setText] = useState(() => (isZeroWindowCandidate ? formatZeroBalanceCountdown(contract, isAr) : ''));

  useEffect(() => {
    if (!isZeroWindowCandidate) {
      setText('');
      return;
    }
    const nextText = formatZeroBalanceCountdown(contract, isAr);
    setText(nextText);
    if (!nextText) return;

    const timer = setInterval(() => {
      setText(formatZeroBalanceCountdown(contract, isAr));
    }, 1000);
    return () => clearInterval(timer);
  }, [contract, isAr, isZeroWindowCandidate]);

  if (!isZeroWindowCandidate || !text || isZeroBalanceExpired24h(contract)) return null;

  return (
    <span className={className}>
      {text}
    </span>
  );
};
