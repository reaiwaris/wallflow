import React from 'react';

import AddIcon from '../assets/icons/mingcute-add-fill.svg';
import AlbumIcon from '../assets/icons/mingcute-album-3-fill.svg';
import GridIcon from '../assets/icons/mingcute-grid-2-fill.svg';
import ArrowRightIcon from '../assets/icons/mingcute-arrow-right-fill.svg';
import BatteryIcon from '../assets/icons/mingcute-battery-3-fill.svg';
import BellIcon from '../assets/icons/mingcute-bell-ringing-fill.svg';
import BluetoothIcon from '../assets/icons/mingcute-bluetooth-fill.svg';
import CalendarIcon from '../assets/icons/mingcute-calendar-fill.svg';
import CellphoneIcon from '../assets/icons/mingcute-cellphone-fill.svg';
import CheckIcon from '../assets/icons/mingcute-check-fill.svg';
import ChevronLeftIcon from '../assets/icons/mingcute-left-line.svg';
import ChevronRightIcon from '../assets/icons/mingcute-right-line.svg';
import ClockIcon from '../assets/icons/mingcute-time-fill.svg';
import FlagIcon from '../assets/icons/mingcute-flag-1-fill.svg';
import EyeIcon from '../assets/icons/mingcute-eye-fill.svg';
import FolderIcon from '../assets/icons/mingcute-folder-fill.svg';
import HeartIcon from '../assets/icons/mingcute-heart-fill.svg';
import ImageIcon from '../assets/icons/mingcute-pic-2-fill.svg';
import LocationIcon from '../assets/icons/mingcute-location-fill.svg';
import LockIcon from '../assets/icons/mingcute-lock-fill.svg';
import MoreIcon from '../assets/icons/mingcute-more-1-fill.svg';
import PauseIcon from '../assets/icons/mingcute-pause-fill.svg';
import RefreshIcon from '../assets/icons/mingcute-refresh-1-fill.svg';
import RulesIcon from '../assets/icons/mingcute-rules-fill.svg';
import SettingsIcon from '../assets/icons/mingcute-settings-1-fill.svg';
import ShieldIcon from '../assets/icons/mingcute-safe-shield-fill.svg';
import ShuffleIcon from '../assets/icons/mingcute-shuffle-2-fill.svg';
import SparklesIcon from '../assets/icons/mingcute-sparkles-fill.svg';
import TrashIcon from '../assets/icons/mingcute-delete-2-fill.svg';
import WifiIcon from '../assets/icons/mingcute-wifi-fill.svg';

import { colors } from '../theme';

/**
 * Every icon on screen comes from the MingCute set that ships in
 * icons/icones-bags-svg — nothing is hand-drawn.
 */
export const icons = {
  album: AlbumIcon,
  grid: GridIcon,
  add: AddIcon,
  arrowRight: ArrowRightIcon,
  battery: BatteryIcon,
  bell: BellIcon,
  bluetooth: BluetoothIcon,
  calendar: CalendarIcon,
  cellphone: CellphoneIcon,
  check: CheckIcon,
  chevronLeft: ChevronLeftIcon,
  chevronRight: ChevronRightIcon,
  clock: ClockIcon,
  eye: EyeIcon,
  flag: FlagIcon,
  folder: FolderIcon,
  heart: HeartIcon,
  image: ImageIcon,
  location: LocationIcon,
  lock: LockIcon,
  more: MoreIcon,
  pause: PauseIcon,
  refresh: RefreshIcon,
  rules: RulesIcon,
  settings: SettingsIcon,
  shield: ShieldIcon,
  shuffle: ShuffleIcon,
  sparkles: SparklesIcon,
  trash: TrashIcon,
  wifi: WifiIcon,
} as const;

export type IconName = keyof typeof icons;

type Props = {
  name: IconName;
  size?: number;
  color?: string;
  fill?: string;
};

export function Icon({ name, size = 20, color = colors.text, fill }: Props) {
  const Component = icons[name];
  return <Component width={size} height={size} color={color} fill={fill ?? color} />;
}
