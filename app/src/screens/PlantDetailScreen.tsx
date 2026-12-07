import React, { useEffect, useRef, useState } from 'react';
import {
  StyleSheet,
  View,
  Text,
  ScrollView,
  Pressable,
  TextInput,
  Alert,
  Platform,
  Modal,
  ActivityIndicator,
  InteractionManager,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useNavigation, useRoute, type RouteProp } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import Svg, { Circle } from 'react-native-svg';
import { colors, font, radius, spacing, dueColor as dueColorFor } from '../theme';
import type { RootStackParamList } from '../navigation/types';
import type {
  Plant,
  MoisturePref,
  FertType,
  WaterSource,
  SoilType,
  LightType,
} from '../types';
import { Image } from 'expo-image';
import { usePlant, useHistory, useJournal } from '../ui/hooks';
import { useWaterAction } from '../ui/useWater';
import { useToast } from '../ui/Toast';
import { PlantAvatar, OptionSheet } from '../ui/components';
import { PotSheet, potSummaryLabel, type PotValues } from '../ui/PotSheet';
import { DateSheet } from '../ui/DateSheet';
import { ImageViewerModal } from '../ui/ImageViewer';
import { addPhotoToHistory, getAllPhotos, formatPhotoDate } from '../logic/photoHistory';
import {
  ChevronLeft,
  Droplet,
  Skip as SkipIcon,
  Repot as RepotIcon,
  Trash,
  Camera,
  Plus,
  Minus,
} from '../ui/icons';
import {
  getClampedInterval,
  getSeasonalMultiplier,
  getSeasonLabel,
  formatDueDate,
  getDaysUntilDue,
  relativeDayLabel,
  isSnoozed,
  getEffectiveIntervalDays,
  canAdjustSchedule,
  MIN_SCHEDULE_DAYS,
  MAX_SCHEDULE_DAYS,
} from '../logic/schedule';
import {
  SOIL_TABLE,
  SOIL_OPTIONS,
  ROOMS,
  MOISTURE_OPTIONS,
  FERT_TYPE_OPTIONS,
  WATER_SRC_OPTIONS,
  DROPDOWN_LABELS,
  displayLabel,
} from '../logic/constants';
import {
  patchPlant,
  setLastWatered,
  saveNotes,
  skipPlant,
  repotPlant,
  undoAction,
  removeHistoryEntry,
  setWateringCadence,
} from '../logic/actions';
import { isWinterFeedPause } from '../logic/fertilize';
import {
  careInfoLookup,
  LIGHT_LABELS,
  HUMIDITY_LABELS,
  DIFFICULTY_LABELS,
  TOXIC_LABELS,
} from '../logic/careInfo';
import { soilWarning } from '../logic/soilFit';
import { rescheduleWateringReminders } from '../logic/notify';
import { getPlants, getHistory, getJournal, dbPut, dbDelete, dbAdd, genId } from '../data/db';
import { choosePhoto, pickRawPhoto, resizeImage } from '../lib/photo';
import {
  localAiAvailable,
  diagnosePlant,
  type DiagnoseResult,
  type WateringVerdict,
} from '../lib/localAi';

type Nav = NativeStackNavigationProp<RootStackParamList>;
type EditorField = 'moisture_pref' | 'fert_type' | 'water_source' | 'soil_type' | 'light_type' | 'room';

// Due-progress ring around the hero avatar (elapsed / effective interval).
const RING_SIZE = 126;
const RING_STROKE = 6;
const RING_R = (RING_SIZE - RING_STROKE) / 2;
const RING_C = 2 * Math.PI * RING_R;
const MS_PER_DAY = 86_400_000;

const VERDICT_LABELS: Record<WateringVerdict, string> = {
  likely_overwatered: 'Probably too wet',
  likely_underwatered: 'Probably too dry',
  watering_ok: 'Watering looks fine',
  unclear: 'Not sure from this photo',
};

interface Editor {
  field: EditorField;
  title: string;
  options: { label: string; value: string }[];
  selected: string;
}

export function PlantDetailScreen() {
  const nav = useNavigation<Nav>();
  const route = useRoute<RouteProp<RootStackParamList, 'PlantDetail'>>();
  const plant = usePlant(route.params.id);
  const allHistory = useHistory();
  const allJournal = useJournal();
  const { water, waterOn } = useWaterAction();
  const toast = useToast();

  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [notesDraft, setNotesDraft] = useState('');
  const [dateOpen, setDateOpen] = useState(false);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [potOpen, setPotOpen] = useState(false);
  const [imageViewerVisible, setImageViewerVisible] = useState(false);
  const [selectedImage, setSelectedImage] = useState<string | null>(null);

  const [aiAvailable, setAiAvailable] = useState(false);
  const [healthSheet, setHealthSheet] = useState<null | 'loading' | 'result' | 'error'>(null);
  const [healthResult, setHealthResult] = useState<DiagnoseResult | null>(null);
  const [healthErrorMsg, setHealthErrorMsg] = useState<string | null>(null);
  const [healthPhoto, setHealthPhoto] = useState<string | null>(null);
  const healthAbortRef = useRef<AbortController | null>(null);
  const healthMountedRef = useRef(true);

  useEffect(() => {
    if (plant) setNotesDraft(plant.notes ?? '');
  }, [plant?.id]);

  // Plant was deleted underneath us.
  useEffect(() => {
    if (!plant) nav.goBack();
  }, [plant, nav]);

  // Gate the health-check action on server availability — hide entirely
  // when unreachable, same as Add Plant's AI features. Abort any in-flight
  // diagnose call on unmount so a late response never lands after teardown.
  useEffect(() => {
    healthMountedRef.current = true;
    localAiAvailable().then((ok) => {
      if (healthMountedRef.current) setAiAvailable(ok);
    });
    return () => {
      healthMountedRef.current = false;
      healthAbortRef.current?.abort();
    };
  }, []);

  const insets = useSafeAreaInsets();

  // "Water every N days" stepper. Shows the pending target right away while the
  // write lands, then falls back to the computed cadence once it matches.
  const [cadencePending, setCadencePending] = useState<number | null>(null);
  const cadenceNow = plant ? Math.max(MIN_SCHEDULE_DAYS, Math.round(getEffectiveIntervalDays(plant))) : 0;
  useEffect(() => {
    if (cadencePending !== null && cadencePending === cadenceNow) setCadencePending(null);
  }, [cadencePending, cadenceNow]);

  if (!plant) return <SafeAreaView style={styles.root} />;

  const interval = getClampedInterval(plant);
  const seasonal = getSeasonalMultiplier(plant.light_type);
  const dueDays = getDaysUntilDue(plant);
  const dueColor = !plant.last_watered
    ? colors.blue
    : isSnoozed(plant)
      ? colors.textTertiary
      : dueDays < 0
        ? colors.red
        : dueDays <= 2
          ? colors.orange
          : colors.textPrimary;

  // Ring progress: how far through the effective interval we are.
  const effectiveInterval = interval * seasonal;
  const elapsedDays = plant.last_watered
    ? (Date.now() - new Date(plant.last_watered).getTime()) / MS_PER_DAY
    : 0;
  const ringProgress = plant.last_watered
    ? Math.max(0.02, Math.min(elapsedDays / effectiveInterval, 1))
    : 0;
  const ringColor = dueColorFor(plant.last_watered ? dueDays : 0, !plant.last_watered);
  const care = careInfoLookup(plant.name);
  const myHistory = allHistory
    .filter((h) => h.plantId === plant.id)
    .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
    .slice(0, 8);

  // Growth journal — oldest first for the timeline strip.
  const myJournal = allJournal
    .filter((j) => j.plant_id === plant.id && j.photo)
    .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
  const lastJournalAt = myJournal.length
    ? new Date(myJournal[myJournal.length - 1].date).getTime()
    : null;
  const repottedRecently =
    plant.last_repotted &&
    Date.now() - new Date(plant.last_repotted).getTime() < 7 * 86_400_000;
  const journalNudge =
    repottedRecently || (lastJournalAt !== null && Date.now() - lastJournalAt > 30 * 86_400_000);

  async function reschedule() {
    rescheduleWateringReminders(getPlants());
  }

  function confirmRemoveActivity(h: (typeof myHistory)[number]) {
    const isWater = h.type === 'Watered' || h.type === 'Watered + Fed';
    Alert.alert(
      isWater ? 'Unwater this plant?' : 'Remove this event?',
      isWater
        ? `This removes the "${h.type}" event and recalculates the schedule.`
        : `This removes the "${h.type}" event.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Remove',
          style: 'destructive',
          onPress: async () => {
            await removeHistoryEntry(h);
            reschedule();
          },
        },
      ],
    );
  }

  function commitName() {
    const n = nameDraft.trim();
    setEditingName(false);
    if (n && plant && n !== plant.name) patchPlant(plant, { name: n });
  }

  // Picking a date logs a real (possibly backdated) watering: learns the gap,
  // adds a History entry, bumps the count, and re-anchors the schedule.
  async function onLastWateredDone(d: Date) {
    setDateOpen(false);
    if (!plant) return;
    if (sameCalendarDay(plant.last_watered, d)) return; // already watered that day — no-op
    waterOn(plant, d);
  }
  async function onLastWateredClear() {
    setDateOpen(false);
    if (!plant) return;
    await setLastWatered(plant, null);
    reschedule();
  }

  async function doSkip() {
    if (!plant) return;
    const { undo } = await skipPlant(plant);
    reschedule();
    toast.show({
      message: `${plant.name} skipped`,
      kind: 'info',
      onUndo: async () => {
        await undoAction(undo);
        reschedule();
      },
    });
  }
  async function doRepot() {
    if (!plant) return;
    const { undo } = await repotPlant(plant);
    toast.show({
      message: 'Repotted — no fertilizer for 2 weeks',
      kind: 'info',
      onUndo: async () => undoAction(undo),
    });
  }

  function stepCadence(delta: -1 | 1) {
    if (!plant) return;
    const base = cadencePending ?? cadenceNow;
    const next = Math.max(MIN_SCHEDULE_DAYS, Math.min(MAX_SCHEDULE_DAYS, base + delta));
    if (next === base) return;
    setCadencePending(next);
    setWateringCadence(plant.id, next).catch(() => {
      setCadencePending(null);
      toast.show({ message: 'Couldn’t save the schedule', kind: 'info' });
    });
  }

  function editNumber(
    field:
      | 'species_baseline_days'
      | 'feed_every_n_waterings',
    label: string,
  ) {
    if (Platform.OS !== 'ios') return; // Alert.prompt is iOS-only
    Alert.prompt(
      label,
      undefined,
      (text) => {
        const n = parseFloat(text);
        if (!isNaN(n) && n >= 0 && plant) patchPlant(plant, { [field]: n } as Partial<Plant>);
      },
      'plain-text',
      String(plant![field] ?? 0),
      'numeric',
    );
  }

  function openEditor(field: EditorField) {
    const map: Record<EditorField, Omit<Editor, 'selected'>> = {
      moisture_pref: {
        field,
        title: 'Moisture preference',
        options: MOISTURE_OPTIONS.map((v) => ({ label: DROPDOWN_LABELS[v], value: v })),
      },
      fert_type: {
        field,
        title: 'Fertilizer type',
        options: FERT_TYPE_OPTIONS.map((v) => ({ label: DROPDOWN_LABELS[v], value: v })),
      },
      water_source: {
        field,
        title: 'Water source',
        options: WATER_SRC_OPTIONS.map((v) => ({ label: DROPDOWN_LABELS[v], value: v })),
      },
      soil_type: {
        field,
        title: 'Soil mix',
        options: SOIL_OPTIONS.map((v) => ({ label: SOIL_TABLE[v].label, value: v })),
      },
      light_type: {
        field,
        title: 'Light',
        options: [
          { label: 'Natural light', value: 'natural' },
          { label: 'Grow light', value: 'grow' },
        ],
      },
      room: { field, title: 'Room', options: ROOMS.map((r) => ({ label: r, value: r })) },
    };
    setEditor({ ...map[field], selected: String((plant as any)[field]) });
  }

  function applyEditor(value: string) {
    if (!editor || !plant) return;
    if (editor.field === 'soil_type' && value !== plant.soil_type) {
      const warn = soilWarning(plant.name, plant.carnivore, value as SoilType);
      if (warn) {
        const target = plant;
        // Let the option sheet finish closing before presenting the alert.
        setTimeout(() => {
          Alert.alert(warn.title, warn.message, [
            { text: 'Cancel', style: 'cancel' },
            {
              text: 'Use anyway',
              style: 'destructive',
              onPress: () => patchPlant(target, { soil_type: value as SoilType }),
            },
          ]);
        }, 400);
        return;
      }
    }
    patchPlant(plant, { [editor.field]: value } as Partial<Plant>);
  }

  /** Store the pot values, deleting keys the user cleared back to "not set" —
   * patchPlant can't remove a field (spread never erases), and Firestore
   * rejects an explicit `undefined`, so build the full doc here instead. */
  async function applyPot(values: PotValues) {
    if (!plant) return;
    const next: any = { ...plant };
    delete next.pot_size;
    delete next.pot_material;
    delete next.pot_drainage;
    if (values.pot_size) next.pot_size = values.pot_size;
    if (values.pot_material) next.pot_material = values.pot_material;
    if (values.pot_drainage !== undefined) next.pot_drainage = values.pot_drainage;
    await dbPut('plants', next);
  }

  function addJournalPhoto() {
    if (!plant) return;
    choosePhoto(
      async (uri) => {
        await dbAdd('journal', {
          id: genId(),
          plant_id: plant.id,
          date: new Date().toISOString(),
          photo: uri,
          note: '',
        });
      },
      { width: 800, square: false },
    );
  }

  function confirmRemoveJournal(entryId: number) {
    Alert.alert('Remove this photo?', 'The journal entry will be deleted.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Remove',
        style: 'destructive',
        onPress: () => dbDelete('journal', entryId),
      },
    ]);
  }

  // ---- Photo health check --------------------------------------------
  // recent_events maps this plant's last 10 water/skip/still-wet/late-answer
  // history entries: "Skipped" -> skip; a "Still wet" defer entry -> still_wet;
  // a watering logged with lateReason "Still wet" -> still_wet (valid evidence
  // the schedule learned from); lateReason "Too busy" -> too_busy (gap
  // discarded from learning); any other Watered/Watered + Fed -> a plain
  // water event.
  function buildDiagnoseParams(image: string) {
    const recentEvents = allHistory
      .filter((h) => h.plantId === plant!.id)
      .filter(
        (h) =>
          h.type === 'Watered' ||
          h.type === 'Watered + Fed' ||
          h.type === 'Skipped' ||
          h.type === 'Still wet',
      )
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
      .slice(0, 10)
      .map((h) => ({
        type: (h.type === 'Skipped'
          ? 'skip'
          : h.type === 'Still wet' || h.lateReason === 'Still wet'
            ? 'still_wet'
            : h.lateReason === 'Too busy'
              ? 'too_busy'
              : 'water') as 'water' | 'skip' | 'still_wet' | 'too_busy',
        days_ago: Math.max(0, Math.round((Date.now() - new Date(h.date).getTime()) / MS_PER_DAY)),
      }));
    return {
      image,
      name: plant!.name.slice(0, 80),
      light_type: plant!.light_type,
      soil_type: plant!.soil_type,
      moisture_pref: plant!.moisture_pref,
      days_since_watered: plant!.last_watered
        ? Math.round((Date.now() - new Date(plant!.last_watered).getTime()) / MS_PER_DAY)
        : null,
      current_interval: Math.max(1, Math.round(getClampedInterval(plant!))),
      watering_count: plant!.watering_count || 0,
      recent_events: recentEvents,
      season: getSeasonLabel().toLowerCase() as 'winter' | 'spring' | 'summer' | 'fall',
      notes: plant!.notes ? plant!.notes.slice(0, 300) : undefined,
      ...(plant!.pot_size ? { pot_size: plant!.pot_size } : {}),
      ...(plant!.pot_material ? { pot_material: plant!.pot_material } : {}),
      ...(plant!.pot_drainage !== undefined ? { pot_drainage: plant!.pot_drainage } : {}),
      carnivore: !!plant!.carnivore,
    };
  }

  function closeHealthSheet() {
    healthAbortRef.current?.abort();
    setHealthSheet(null);
  }

  // Present the loading sheet after the picker's dismiss animation/interactions
  // settle — on iOS an RN Modal opened in the same tick the picker resolves
  // can silently fail to appear. runAfterInteractions covers the common case;
  // the timeout is a fallback if no interaction handle is pending. Returns a
  // canceller so a fast response can suppress a still-pending "loading" from
  // clobbering the 'result'/'error' state it already set.
  function presentHealthLoading(controller: AbortController): () => void {
    let shown = false;
    const show = () => {
      if (shown) return;
      shown = true;
      if (!healthMountedRef.current || controller.signal.aborted) return;
      setHealthSheet('loading');
    };
    const handle = InteractionManager.runAfterInteractions(show);
    const timer = setTimeout(show, 350);
    return () => {
      shown = true;
      handle.cancel();
      clearTimeout(timer);
    };
  }

  async function runHealthCheck(rawUri: string) {
    healthAbortRef.current?.abort();
    const controller = new AbortController();
    healthAbortRef.current = controller;
    setHealthResult(null);
    setHealthErrorMsg(null);
    const cancelPresent = presentHealthLoading(controller);
    try {
      const uri768 = await resizeImage(rawUri, 768);
      if (!healthMountedRef.current || controller.signal.aborted) return;
      const result = await diagnosePlant(buildDiagnoseParams(uri768), { signal: controller.signal });
      if (!healthMountedRef.current || controller.signal.aborted) return;
      cancelPresent();
      if (!result.ok) {
        setHealthErrorMsg(
          result.reason === 'rate_limited'
            ? (result.retryAfterS ?? 0) > 3600
              ? 'Daily limit reached, try tomorrow'
              : 'Busy right now, try again in a minute'
            : "Couldn't check right now",
        );
        setHealthSheet('error');
        return;
      }
      setHealthPhoto(uri768);
      setHealthResult(result.data);
      setHealthSheet('result');
    } catch {
      if (!healthMountedRef.current || controller.signal.aborted) return;
      cancelPresent();
      setHealthErrorMsg("Couldn't check right now");
      setHealthSheet('error');
    }
  }

  function onHealthCheckPress() {
    pickRawPhoto().then((rawUri) => {
      if (rawUri) runHealthCheck(rawUri);
    });
  }

  async function saveHealthToJournal() {
    if (!plant || !healthResult || !healthPhoto) return;
    const note = [VERDICT_LABELS[healthResult.watering_verdict], healthResult.summary, ...healthResult.actions.slice(0, 2)]
      .filter(Boolean)
      .join(' — ')
      .slice(0, 500);
    await dbAdd('journal', {
      id: genId(),
      plant_id: plant.id,
      date: new Date().toISOString(),
      photo: healthPhoto,
      note,
    });
    toast.show({ message: 'Saved to journal' });
    closeHealthSheet();
  }

  function confirmDelete() {
    Alert.alert('Delete plant?', `${plant!.name} and its history will be removed.`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          const id = plant!.id;
          for (const h of getHistory().filter((h) => h.plantId === id)) {
            await dbDelete('history', h.id);
          }
          for (const j of getJournal().filter((j) => j.plant_id === id)) {
            await dbDelete('journal', j.id);
          }
          await dbDelete('plants', id);
          reschedule();
          nav.goBack();
        },
      },
    ]);
  }

  return (
    <SafeAreaView style={styles.root} edges={['top']}>
      <View style={styles.topBar}>
        <Pressable style={styles.backBtn} onPress={() => nav.goBack()} hitSlop={8}>
          <ChevronLeft size={18} color={colors.textSecondary} />
          <Text style={styles.backText}>Plants</Text>
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false}>
        {/* Hero */}
        <View style={styles.hero}>
          {/* Photo viewer - tap to enlarge */}
          <Pressable onPress={() => plant.photo && (setSelectedImage(plant.photo), setImageViewerVisible(true))}>
            <View style={styles.ringWrap}>
              <Svg width={RING_SIZE} height={RING_SIZE} style={StyleSheet.absoluteFill}>
                <Circle
                  cx={RING_SIZE / 2}
                  cy={RING_SIZE / 2}
                  r={RING_R}
                  stroke={colors.surfaceElevated}
                  strokeWidth={RING_STROKE}
                  fill="none"
                />
                {ringProgress > 0 && (
                  <Circle
                    cx={RING_SIZE / 2}
                    cy={RING_SIZE / 2}
                    r={RING_R}
                    stroke={ringColor}
                    strokeWidth={RING_STROKE}
                    fill="none"
                    strokeLinecap="round"
                    strokeDasharray={`${RING_C}`}
                    strokeDashoffset={RING_C * (1 - ringProgress)}
                    transform={`rotate(-90 ${RING_SIZE / 2} ${RING_SIZE / 2})`}
                  />
                )}
              </Svg>
              <PlantAvatar uri={plant.photo} size={104} />
              {/* Camera badge - tap to take photo */}
              <Pressable
                style={styles.cameraBadge}
                onPress={() =>
                  choosePhoto((uri) => {
                    const updated = addPhotoToHistory(plant, uri);
                    patchPlant(plant, { photo: updated.photo, photo_history: updated.photo_history });
                    // Journal entry creation coming in next phase
                  })
                }
                hitSlop={8}
              >
                <Camera size={15} color={colors.black} />
              </Pressable>
            </View>
          </Pressable>
          {editingName ? (
            <TextInput
              value={nameDraft}
              onChangeText={setNameDraft}
              autoFocus
              onBlur={commitName}
              onSubmitEditing={commitName}
              style={styles.nameInput}
              returnKeyType="done"
            />
          ) : (
            <Pressable
              onPress={() => {
                setNameDraft(plant.name);
                setEditingName(true);
              }}
            >
              <Text style={styles.name}>{plant.name}</Text>
            </Pressable>
          )}

          {/* Quiet stat strip */}
          <View style={styles.statStrip}>
            <Stat value={`${Math.round(effectiveInterval)}d`} label="Interval" />
            <View style={styles.statDivider} />
            <Stat value={displayLabel(plant.moisture_pref)} label="Moisture" />
            <View style={styles.statDivider} />
            <Stat value={plant.light_type === 'grow' ? 'Grow' : 'Natural'} label="Light" />
            <View style={styles.statDivider} />
            <Stat
              value={
                plant.carnivore || !plant.feed_every_n_waterings
                  ? 'Never'
                  : `Every ${plant.feed_every_n_waterings}`
              }
              label="Feed"
            />
          </View>
        </View>

        {/* Growth Progress - Photo History */}
        {(plant.photo || plant.photo_history?.length) && (
          <View style={styles.growthSection}>
            <Text style={styles.sectionTitle}>Growth Progress</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.photoGallery}>
              {getAllPhotos(plant).map((item, idx) => (
                <Pressable
                  key={idx}
                  onPress={() => (setSelectedImage(item.photo), setImageViewerVisible(true))}
                  style={styles.photoThumb}
                >
                  <Image
                    source={{ uri: item.photo }}
                    style={styles.photoThumbImage}
                    contentFit="cover"
                  />
                  {item.isFirst && <View style={styles.firstPhotoLabel}><Text style={styles.firstPhotoText}>First</Text></View>}
                  <Text style={styles.photoThumbDate}>{formatPhotoDate(item.date)}</Text>
                </Pressable>
              ))}
            </ScrollView>
          </View>
        )}

        {/* Quick actions */}
        <View style={styles.actions}>
          <ActionBtn
            label="Water"
            tint={colors.green}
            bg={colors.greenBg}
            onPress={() => water(plant)}
            onLongPress={() => setDateOpen(true)}
          >
            <Droplet size={18} color={colors.green} />
          </ActionBtn>
          <ActionBtn label="Skip" tint={colors.textSecondary} bg="rgba(142,142,147,0.1)" onPress={doSkip}>
            <SkipIcon size={18} color={colors.textSecondary} />
          </ActionBtn>
          <ActionBtn label="Repot" tint={colors.orange} bg={colors.orangeBg} onPress={doRepot}>
            <RepotIcon size={18} color={colors.orange} />
          </ActionBtn>
        </View>

        {plant.carnivore && (
          <View style={styles.warning}>
            <Text style={styles.warningText}>
              Carnivorous — distilled or rain water only, never fertilize.
            </Text>
          </View>
        )}

        {care?.pet_toxic === 'toxic' && (
          <Text style={styles.toxicNote}>Toxic to cats &amp; dogs — keep out of reach.</Text>
        )}

        {/* Schedule */}
        <Section title="Schedule">
          <Row label="Last watered" value={relativeDayLabel(plant.last_watered)} onPress={() => setDateOpen(true)} />
          <Row label="Next due" value={formatDueDate(plant)} valueColor={dueColor} />
          {canAdjustSchedule(plant) ? (
            <CadenceRow
              days={cadencePending ?? cadenceNow}
              note={
                seasonal !== 1
                  ? `Includes ${getSeasonLabel().toLowerCase()} slowdown · keeps learning from your waterings`
                  : 'Keeps learning from your waterings'
              }
              onLess={() => stepCadence(1)}
              onMore={() => stepCadence(-1)}
            />
          ) : (
            <Row label="Water every" value="2 days · kept moist" />
          )}
          <Row label="Learned interval" value={`${interval.toFixed(1)} days`} />
          <Row label="Seasonal" value={`${seasonal.toFixed(2)}× · ${getSeasonLabel()}`} />
          <Row label="Waterings logged" value={String(plant.watering_count || 0)} last />
        </Section>

        {/* Care profile */}
        <Section title="Care profile">
          <Row label="Moisture" value={displayLabel(plant.moisture_pref)} onPress={() => openEditor('moisture_pref')} />
          <Row
            label="Baseline interval"
            value={`${Math.round(plant.species_baseline_days * 10) / 10} days`}
            onPress={Platform.OS === 'ios' ? () => editNumber('species_baseline_days', 'Baseline days between waterings') : undefined}
          />
          <Row label="Fertilizer" value={displayLabel(plant.fert_type)} onPress={() => openEditor('fert_type')} />
          <Row
            label="Feed every"
            value={
              plant.feed_every_n_waterings
                ? `${plant.feed_every_n_waterings} waterings${isWinterFeedPause(plant) ? ' · winter ×2' : ''}`
                : 'Never'
            }
            onPress={Platform.OS === 'ios' ? () => editNumber('feed_every_n_waterings', 'Feed every N waterings (0 = never)') : undefined}
          />
          <Row label="Water source" value={displayLabel(plant.water_source)} onPress={() => openEditor('water_source')} last />
        </Section>

        {/* Bundled plant knowledge (Phase 3) */}
        {care && (
          <Section title="Plant care guide">
            <Row label="Light" value={LIGHT_LABELS[care.light_needs]} />
            <Row label="Humidity" value={HUMIDITY_LABELS[care.humidity_pref]} />
            <Row label="Temperature" value={care.temp_range} />
            <Row label="Difficulty" value={DIFFICULTY_LABELS[care.difficulty]} />
            <Row
              label="Pets"
              value={TOXIC_LABELS[care.pet_toxic]}
              valueColor={
                care.pet_toxic === 'toxic'
                  ? colors.redSoft
                  : care.pet_toxic === 'mild'
                    ? colors.orange
                    : colors.green
              }
            />
            <Text style={styles.careNotes}>{care.care_notes}</Text>
          </Section>
        )}

        {/* Symptom troubleshooter entry */}
        <View style={styles.section}>
          <Pressable
            style={styles.troubleshootBtn}
            onPress={() => nav.navigate('Troubleshoot', { id: plant.id })}
          >
            <Text style={styles.troubleshootText}>What’s wrong with my plant?</Text>
            <Text style={styles.troubleshootSub}>
              Pick a symptom and get a diagnosis based on this plant’s real watering data.
            </Text>
          </Pressable>
          {aiAvailable && (
            <Pressable style={[styles.troubleshootBtn, { marginTop: 8 }]} onPress={onHealthCheckPress}>
              <Text style={styles.troubleshootText}>Check plant health</Text>
              <Text style={styles.troubleshootSub}>
                Take or choose a photo for a quick look at how it’s doing.
              </Text>
            </Pressable>
          )}
        </View>

        {/* Setup */}
        <Section title="Setup">
          <Row label="Room" value={plant.room || '—'} onPress={() => openEditor('room')} />
          <Row label="Light" value={plant.light_type === 'grow' ? 'Grow light' : 'Natural'} onPress={() => openEditor('light_type')} />
          <Row label="Soil mix" value={SOIL_TABLE[plant.soil_type]?.short ?? '—'} onPress={() => openEditor('soil_type')} />
          <Row label="Pot" value={potSummaryLabel(plant)} onPress={() => setPotOpen(true)} last />
        </Section>

        {/* Notes */}
        <Section title="Notes">
          <TextInput
            value={notesDraft}
            onChangeText={setNotesDraft}
            onBlur={() => plant && saveNotes(plant, notesDraft)}
            placeholder="Add a note…"
            placeholderTextColor={colors.textMuted}
            multiline
            style={styles.notes}
          />
        </Section>

        {/* Growth journal (Phase 4) */}
        <Section title="Growth journal">
          {myJournal.length >= 2 && (
            <View style={styles.thenNowRow}>
              <View style={styles.thenNowCol}>
                <Image
                  source={{ uri: myJournal[0].photo! }}
                  style={styles.thenNowImg}
                  contentFit="cover"
                  transition={120}
                />
                <Text style={styles.thenNowLabel}>{monthYear(myJournal[0].date)}</Text>
              </View>
              <View style={styles.thenNowCol}>
                <Image
                  source={{ uri: myJournal[myJournal.length - 1].photo! }}
                  style={styles.thenNowImg}
                  contentFit="cover"
                  transition={120}
                />
                <Text style={styles.thenNowLabel}>
                  {monthYear(myJournal[myJournal.length - 1].date)}
                </Text>
              </View>
            </View>
          )}
          {myJournal.length > 0 ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.stripRow}
            >
              {myJournal.map((j) => (
                <Pressable
                  key={j.id}
                  onLongPress={() => confirmRemoveJournal(j.id)}
                  delayLongPress={350}
                >
                  <Image
                    source={{ uri: j.photo! }}
                    style={styles.stripImg}
                    contentFit="cover"
                    transition={120}
                  />
                </Pressable>
              ))}
            </ScrollView>
          ) : (
            <Text style={styles.journalEmpty}>
              Watch it grow — photos you add build a timeline here.
            </Text>
          )}
          {journalNudge && myJournal.length > 0 && (
            <Text style={styles.journalNudge}>
              {repottedRecently
                ? 'Freshly repotted — a good moment for a photo.'
                : 'It’s been a while — add a growth photo?'}
            </Text>
          )}
          <Pressable style={styles.journalAddBtn} onPress={addJournalPhoto}>
            <Camera size={15} color={colors.green} />
            <Text style={styles.journalAddText}>Add a growth photo</Text>
          </Pressable>
        </Section>

        {/* History */}
        {myHistory.length > 0 && (
          <Section title="Recent activity">
            {myHistory.map((h) => (
              <Pressable
                key={h.id}
                style={styles.histRow}
                onLongPress={() => confirmRemoveActivity(h)}
                delayLongPress={350}
              >
                <Text style={styles.histType}>
                  {h.type}
                  {h.lateReason ? <Text style={styles.histReason}>{`  ·  ${h.lateReason}`}</Text> : ''}
                </Text>
                <Text style={styles.histDate}>
                  {new Date(h.date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
                </Text>
              </Pressable>
            ))}
          </Section>
        )}

        <Pressable style={styles.deleteBtn} onPress={confirmDelete}>
          <Trash size={17} color={colors.red} />
          <Text style={styles.deleteText}>Delete plant</Text>
        </Pressable>
      </ScrollView>

      <DateSheet
        visible={dateOpen}
        title="When did you water?"
        allowClear
        onDone={onLastWateredDone}
        onClear={onLastWateredClear}
        onClose={() => setDateOpen(false)}
      />
      <OptionSheet
        visible={!!editor}
        title={editor?.title ?? ''}
        options={editor?.options ?? []}
        selected={editor?.selected}
        onSelect={applyEditor}
        onClose={() => setEditor(null)}
      />
      <PotSheet
        visible={potOpen}
        initial={plant}
        onDone={(values) => {
          setPotOpen(false);
          applyPot(values);
        }}
        onClose={() => setPotOpen(false)}
      />

      <ImageViewerModal
        visible={imageViewerVisible}
        imageUri={selectedImage}
        onClose={() => setImageViewerVisible(false)}
      />

      <Modal visible={healthSheet !== null} transparent animationType="slide" onRequestClose={closeHealthSheet}>
        <Pressable style={styles.healthScrim} onPress={closeHealthSheet}>
          <Pressable
            style={[styles.healthSheet, { paddingBottom: insets.bottom + 16 }]}
            onPress={(e) => e.stopPropagation()}
          >
            <View style={styles.healthHandle} />
            {healthSheet === 'loading' && (
              <View style={styles.healthLoading}>
                <ActivityIndicator size="small" color={colors.textTertiary} />
                <Text style={styles.healthLoadingText}>Looking at your plant…</Text>
              </View>
            )}
            {healthSheet === 'error' && (
              <View style={styles.healthLoading}>
                <Text style={styles.healthErrorText}>{healthErrorMsg}</Text>
                <Pressable style={styles.healthDoneBtn} onPress={closeHealthSheet}>
                  <Text style={styles.healthDoneText}>Done</Text>
                </Pressable>
              </View>
            )}
            {healthSheet === 'result' && healthResult && (
              <ScrollView style={styles.healthScroll}>
                {healthResult.not_a_plant ? (
                  <Text style={styles.healthVerdict}>Couldn’t spot a plant in that photo.</Text>
                ) : (
                  <>
                    <Text style={styles.healthVerdict}>{VERDICT_LABELS[healthResult.watering_verdict]}</Text>
                    {healthResult.summary && <Text style={styles.healthSummary}>{healthResult.summary}</Text>}
                    {healthResult.observations.length > 0 && (
                      <View style={styles.healthSection}>
                        <Text style={styles.healthSectionLabel}>What it sees</Text>
                        {healthResult.observations.map((o, i) => (
                          <Text key={i} style={styles.healthLine}>{o}</Text>
                        ))}
                      </View>
                    )}
                    {healthResult.likely_causes.length > 0 && (
                      <View style={styles.healthSection}>
                        <Text style={styles.healthSectionLabel}>Likely cause</Text>
                        {healthResult.likely_causes.map((c, i) => (
                          <Text key={i} style={styles.healthLine}>
                            {c.cause}
                            <Text style={styles.healthPct}>{`  ${Math.round(c.confidence * 100)}%`}</Text>
                          </Text>
                        ))}
                      </View>
                    )}
                    {healthResult.actions.length > 0 && (
                      <View style={styles.healthSection}>
                        <Text style={styles.healthSectionLabel}>Try this</Text>
                        {healthResult.actions.map((a, i) => (
                          <Text key={i} style={styles.healthLine}>{a}</Text>
                        ))}
                      </View>
                    )}
                  </>
                )}
                <View style={styles.healthBtnRow}>
                  {!healthResult.not_a_plant && (
                    <Pressable style={styles.healthSaveBtn} onPress={saveHealthToJournal}>
                      <Text style={styles.healthSaveText}>Save to journal</Text>
                    </Pressable>
                  )}
                  <Pressable style={styles.healthDoneBtn} onPress={closeHealthSheet}>
                    <Text style={styles.healthDoneText}>Done</Text>
                  </Pressable>
                </View>
              </ScrollView>
            )}
          </Pressable>
        </Pressable>
      </Modal>
    </SafeAreaView>
  );
}

function monthYear(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', year: 'numeric' });
}

function Stat({ value, label }: { value: string; label: string }) {
  return (
    <View style={styles.stat}>
      <Text style={styles.statValue} numberOfLines={1}>
        {value}
      </Text>
      <Text style={styles.statLabel} numberOfLines={1}>
        {label}
      </Text>
    </View>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <View style={styles.section}>
      <Text style={styles.sectionTitle}>{title}</Text>
      <View style={styles.card}>{children}</View>
    </View>
  );
}

/** True if an ISO date string falls on the same calendar day as a Date. */
function sameCalendarDay(iso: string | null, d: Date): boolean {
  if (!iso) return false;
  const a = new Date(iso);
  return (
    a.getFullYear() === d.getFullYear() &&
    a.getMonth() === d.getMonth() &&
    a.getDate() === d.getDate()
  );
}

function Row({
  label,
  value,
  valueColor,
  onPress,
  last,
}: {
  label: string;
  value: string;
  valueColor?: string;
  onPress?: () => void;
  last?: boolean;
}) {
  const content = (
    <View style={[styles.row, last && { borderBottomWidth: 0 }]}>
      <Text style={styles.rowLabel}>{label}</Text>
      <Text style={[styles.rowValue, valueColor ? { color: valueColor } : null, onPress ? { color: colors.green } : null]}>
        {value}
      </Text>
    </View>
  );
  return onPress ? <Pressable onPress={onPress}>{content}</Pressable> : content;
}

/**
 * "Water every N days" with − (more often) / + (less often). Steps of one day;
 * the change rescales the plant's baseline and learned gaps together, so the
 * number shown is exactly what drives the next due date.
 */
function CadenceRow({
  days,
  note,
  onMore,
  onLess,
}: {
  days: number;
  note: string;
  onMore: () => void;
  onLess: () => void;
}) {
  const atMin = days <= MIN_SCHEDULE_DAYS;
  const atMax = days >= MAX_SCHEDULE_DAYS;
  return (
    <View style={styles.cadenceRow}>
      <View style={styles.cadenceText}>
        <Text style={styles.cadenceLabel}>Water every</Text>
        <Text style={styles.cadenceNote}>{note}</Text>
      </View>
      <View style={styles.cadenceStepper}>
        <Pressable
          style={[styles.cadenceBtn, atMin && styles.cadenceBtnOff]}
          onPress={onMore}
          disabled={atMin}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Water more often"
        >
          <Minus size={16} color={colors.green} />
        </Pressable>
        <Text style={styles.cadenceValue} accessibilityLiveRegion="polite">
          {days === 1 ? '1 day' : `${days} days`}
        </Text>
        <Pressable
          style={[styles.cadenceBtn, atMax && styles.cadenceBtnOff]}
          onPress={onLess}
          disabled={atMax}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Water less often"
        >
          <Plus size={16} color={colors.green} />
        </Pressable>
      </View>
    </View>
  );
}

function ActionBtn({
  label,
  tint,
  bg,
  onPress,
  onLongPress,
  children,
}: {
  label: string;
  tint: string;
  bg: string;
  onPress: () => void;
  onLongPress?: () => void;
  children: React.ReactNode;
}) {
  return (
    <Pressable
      style={[styles.actionBtn, { backgroundColor: bg }]}
      onPress={onPress}
      onLongPress={onLongPress}
    >
      {children}
      <Text style={[styles.actionLabel, { color: tint }]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  topBar: { paddingHorizontal: spacing.lg, paddingVertical: 8 },
  backBtn: { flexDirection: 'row', alignItems: 'center', gap: 2, alignSelf: 'flex-start', paddingVertical: 4 },
  backText: { color: colors.textSecondary, fontSize: font.size.xl, fontWeight: font.weight.medium },
  scroll: { paddingBottom: 60 },

  hero: { alignItems: 'center', paddingTop: 8, paddingBottom: 20 },
  ringWrap: {
    width: RING_SIZE,
    height: RING_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
  },
  statStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'stretch',
    marginTop: 16,
    marginHorizontal: spacing.lg,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    paddingVertical: 10,
  },
  stat: { flex: 1, alignItems: 'center', paddingHorizontal: 4 },
  statValue: {
    color: colors.textPrimary,
    fontSize: font.size.md,
    fontWeight: font.weight.semibold,
  },
  statLabel: {
    color: colors.textMuted,
    fontSize: font.size.xs,
    fontWeight: font.weight.medium,
    textTransform: 'uppercase',
    letterSpacing: 0.4,
    marginTop: 3,
  },
  statDivider: {
    width: StyleSheet.hairlineWidth,
    alignSelf: 'stretch',
    backgroundColor: colors.hairline,
  },
  cameraBadge: {
    position: 'absolute',
    right: 4,
    bottom: 8,
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: colors.green,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 3,
    borderColor: colors.bg,
  },
  name: { color: colors.textPrimary, fontSize: 24, fontWeight: font.weight.bold, marginTop: 14, letterSpacing: -0.3 },
  nameInput: {
    color: colors.textPrimary,
    fontSize: 22,
    fontWeight: font.weight.bold,
    textAlign: 'center',
    marginTop: 14,
    backgroundColor: colors.surface,
    borderWidth: 1.5,
    borderColor: colors.green,
    borderRadius: radius.md,
    paddingVertical: 8,
    paddingHorizontal: 16,
    minWidth: 220,
  },

  actions: { flexDirection: 'row', gap: 10, paddingHorizontal: spacing.lg, marginBottom: 8 },
  actionBtn: {
    flex: 1,
    height: 56,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
  },
  actionLabel: { fontSize: font.size.base, fontWeight: font.weight.semibold },

  warning: {
    marginHorizontal: spacing.lg,
    marginTop: 8,
    backgroundColor: colors.redBg,
    borderWidth: 1,
    borderColor: 'rgba(255,69,58,0.12)',
    borderRadius: radius.md,
    padding: 13,
  },
  warningText: { color: colors.redSoft, fontSize: font.size.base, fontWeight: font.weight.medium, textAlign: 'center' },
  toxicNote: {
    color: colors.redSoft,
    fontSize: font.size.base,
    fontWeight: font.weight.medium,
    textAlign: 'center',
    marginTop: 10,
    marginHorizontal: spacing.lg,
  },
  careNotes: {
    color: colors.textSecondary,
    fontSize: font.size.md,
    lineHeight: 20,
    paddingVertical: 13,
  },
  troubleshootBtn: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    paddingVertical: 14,
    paddingHorizontal: 16,
  },
  troubleshootText: { color: colors.green, fontSize: font.size.lg, fontWeight: font.weight.semibold },
  troubleshootSub: { color: colors.textTertiary, fontSize: font.size.sm, marginTop: 3, lineHeight: 17 },

  thenNowRow: { flexDirection: 'row', gap: 10, paddingTop: 14 },
  thenNowCol: { flex: 1 },
  thenNowImg: {
    width: '100%',
    aspectRatio: 1,
    borderRadius: radius.sm,
    backgroundColor: colors.surfaceElevated,
  },
  thenNowLabel: {
    color: colors.textMuted,
    fontSize: font.size.xs,
    fontWeight: font.weight.medium,
    textAlign: 'center',
    marginTop: 5,
  },
  stripRow: { gap: 8, paddingVertical: 14 },
  stripImg: {
    width: 72,
    height: 72,
    borderRadius: radius.sm,
    backgroundColor: colors.surfaceElevated,
  },
  journalEmpty: {
    color: colors.textMuted,
    fontSize: font.size.md,
    lineHeight: 20,
    paddingTop: 14,
  },
  journalNudge: {
    color: colors.green,
    fontSize: font.size.sm,
    fontWeight: font.weight.medium,
  },
  journalAddBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
    paddingVertical: 13,
  },
  journalAddText: { color: colors.green, fontSize: font.size.md, fontWeight: font.weight.semibold },

  section: { marginTop: 22, paddingHorizontal: spacing.lg },
  sectionTitle: {
    color: colors.textMuted,
    fontSize: font.size.xs,
    fontWeight: font.weight.semibold,
    textTransform: 'uppercase',
    letterSpacing: 0.6,
    marginBottom: 8,
    paddingLeft: 2,
  },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: 16,
  },
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  rowLabel: { color: colors.textSecondary, fontSize: font.size.md },
  cadenceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 12,
    gap: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  cadenceText: { flex: 1 },
  cadenceLabel: { color: colors.textPrimary, fontSize: font.size.md, fontWeight: font.weight.medium },
  cadenceNote: { color: colors.textTertiary, fontSize: font.size.xs, marginTop: 2 },
  cadenceStepper: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  cadenceBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: colors.surfaceElevated,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cadenceBtnOff: { opacity: 0.35 },
  cadenceValue: {
    color: colors.textPrimary,
    fontSize: font.size.md,
    fontWeight: font.weight.semibold,
    minWidth: 64,
    textAlign: 'center',
  },
  rowValue: { color: colors.textPrimary, fontSize: font.size.md, fontWeight: font.weight.medium },

  notes: {
    color: colors.textPrimary,
    fontSize: font.size.md,
    minHeight: 64,
    paddingVertical: 14,
    textAlignVertical: 'top',
  },

  histRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  histType: { color: colors.textPrimary, fontSize: font.size.md, fontWeight: font.weight.medium },
  histReason: { color: colors.orange, fontWeight: font.weight.regular },
  histDate: { color: colors.textMuted, fontSize: font.size.sm },

  deleteBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    marginHorizontal: spacing.lg,
    marginTop: 28,
    paddingVertical: 15,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: 'rgba(255,69,58,0.16)',
    backgroundColor: colors.redBg,
  },
  deleteText: { color: colors.red, fontSize: font.size.lg, fontWeight: font.weight.semibold },

  growthSection: { marginTop: 20, paddingHorizontal: spacing.lg },
  photoGallery: { marginTop: 8, marginHorizontal: -spacing.lg, paddingHorizontal: spacing.lg },
  photoThumb: { marginRight: 10, alignItems: 'center' },
  photoThumbImage: { width: 80, height: 80, borderRadius: radius.md },
  photoThumbDate: { color: colors.textMuted, fontSize: font.size.xs, marginTop: 4, textAlign: 'center' },
  firstPhotoLabel: {
    position: 'absolute',
    top: 4,
    right: 4,
    backgroundColor: colors.green,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
  },
  firstPhotoText: { color: colors.black, fontSize: font.size.xs, fontWeight: font.weight.semibold },

  healthScrim: { flex: 1, backgroundColor: colors.scrim, justifyContent: 'flex-end' },
  healthSheet: {
    backgroundColor: colors.surface,
    borderTopLeftRadius: radius.xl,
    borderTopRightRadius: radius.xl,
    paddingHorizontal: spacing.xl,
    paddingTop: 10,
    borderTopWidth: 1,
    borderColor: colors.hairline,
  },
  healthHandle: {
    width: 40,
    height: 4,
    borderRadius: 2,
    backgroundColor: colors.textMuted,
    alignSelf: 'center',
    marginBottom: 14,
  },
  healthScroll: { maxHeight: 460 },
  healthLoading: { alignItems: 'center', gap: 10, paddingVertical: 28 },
  healthLoadingText: { color: colors.textTertiary, fontSize: font.size.md },
  healthErrorText: { color: colors.textTertiary, fontSize: font.size.md, textAlign: 'center' },
  healthVerdict: {
    color: colors.textPrimary,
    fontSize: font.size.xl,
    fontWeight: font.weight.semibold,
    marginBottom: 6,
  },
  healthSummary: { color: colors.textSecondary, fontSize: font.size.md, lineHeight: 20, marginBottom: 6 },
  healthSection: { marginTop: 14 },
  healthSectionLabel: {
    color: colors.textMuted,
    fontSize: font.size.xs,
    fontWeight: font.weight.semibold,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginBottom: 6,
  },
  healthLine: { color: colors.textPrimary, fontSize: font.size.md, lineHeight: 20, marginBottom: 4 },
  healthPct: { color: colors.textTertiary, fontWeight: font.weight.regular, fontSize: font.size.sm },
  healthBtnRow: { flexDirection: 'row', gap: 10, marginTop: 20, marginBottom: 4 },
  healthSaveBtn: {
    flex: 1,
    height: 50,
    borderRadius: radius.md,
    backgroundColor: colors.greenBg,
    alignItems: 'center',
    justifyContent: 'center',
  },
  healthSaveText: { color: colors.green, fontSize: font.size.md, fontWeight: font.weight.semibold },
  healthDoneBtn: {
    flex: 1,
    height: 50,
    borderRadius: radius.md,
    backgroundColor: colors.green,
    alignItems: 'center',
    justifyContent: 'center',
  },
  healthDoneText: { color: colors.black, fontSize: font.size.md, fontWeight: font.weight.semibold },
});
