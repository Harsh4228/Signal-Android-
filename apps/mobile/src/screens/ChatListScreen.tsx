import { LockedChatsPrompt } from './ChatLook';
import { appLock, useLock } from '../messenger';

/** Locked chats stay open while moving between chats, until the app locks again. */
let lockedOpen = false;
import { useEffect, useState } from 'react';
import { Alert, FlatList, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Lock, LockOpen, PenLine, Archive, ArchiveRestore, BellOff, Ban, Bell, Building2, ChevronDown, ChevronLeft, Eraser, StarOff, Trash2, UsersRound, X, EllipsisVertical, Headset, ListPlus, ListX, Pencil, Plus, Megaphone, Pin, PinOff, ShoppingBag, Star, MessageSquarePlus, Search, Settings, ShieldCheck, FileText } from 'lucide-react-native';
import { MessengerClient, isGroupKey, type ChatList } from '@meetme/core';
import { client, useClient } from '../messenger';
import { colors, s } from '../theme';
import { UI_FONT_CAP } from '../theme';
import { Banner, Button, ChatAvatar, Field, Header, IconButton, Sheet, shortTime, typingText } from '../ui';
import { DirectoryList, openDirectChat } from './DirectoryScreen';
import { AvatarTap } from './Profile';
import { CompanyBadge } from './Company';
import { ChatListEditor } from './Lists';
import type { Route } from '../App';

export function ChatListScreen({ navigate, onError }: { navigate: (r: Route) => void; onError: (m: string) => void }) {
  const c = useClient();
  const [filter, setFilter] = useState('');
  const [more, setMore] = useState(false);
  const [archived, setArchived] = useState(false);
  /** "Locked chats" is open (after the PIN); stays open until the app locks again. */
  const [lockedView, setLockedViewState] = useState(lockedOpen);
  const setLockedView = (v: boolean) => {
    lockedOpen = v;
    setLockedViewState(v);
  };
  const [askPin, setAskPin] = useState(false);
  const lock = useLock();
  useEffect(() => {
    if (lock.locked) setLockedView(false);
  }, [lock.locked]);
  const lockedCount = c.lockedChats().length;
  const toggleChatLock = (key: string) => {
    if (!c.isLocked(key) && !appLock.enabled) return onError('Set up App lock in Settings first: locked chats open with its PIN');
    client.lockChat(key, !c.isLocked(key));
    onError(c.isLocked(key) ? 'Chat locked: find it under "Locked chats"' : 'Chat unlocked');
  };
  const [acting, setActing] = useState<string | null>(null);
  const [view, setView] = useState('all');
  const [editingList, setEditingList] = useState<ChatList | 'new' | null>(null);
  const [pickDept, setPickDept] = useState(false);

  const q = filter.trim().toLowerCase();
  const all = c.chatKeys();
  const deptsOf = (k: string) => (isGroupKey(k) ? [] : (c.profileOf(k)?.departments ?? []));
  // The filter chips, like WhatsApp: All, Unread, Favourites, Groups, Channels, a department.
  const activeList = view.startsWith('list:') ? c.chatLists.find((l) => l.id === view.slice(5)) : undefined;
  const show = (k: string) =>
    view === 'all' ||
    (view === 'unread' && c.getUnread(k) > 0) ||
    (view === 'favourites' && c.isFavourite(k)) ||
    (view === 'groups' && isGroupKey(k) && !c.isChannel(k)) ||
    (view === 'channels' && c.isChannel(k)) ||
    (view.startsWith('dept:') && deptsOf(k).includes(view.slice(5))) ||
    (view.startsWith('list:') && !!activeList && c.inChatList(activeList, k));
  // Pinned first, then the newest; archived chats have their own list (like WhatsApp).
  const sorted = (lockedView ? c.lockedChats() : c.orderedChats({ archived }))
    .filter((k) => show(k) && (!q || c.chatTitle(k).toLowerCase().includes(q) || deptsOf(k).some((d) => d.toLowerCase().includes(q))));
  const allDepartments = [...new Set(all.flatMap(deptsOf))].sort();
  const unreadChats = all.filter((k) => c.getUnread(k) > 0 && !c.isArchived(k)).length;
  const dept = view.startsWith('dept:') ? view.slice(5) : '';
  const chips: [string, string][] = [
    ['all', 'All'],
    ['unread', unreadChats ? `Unread ${unreadChats}` : 'Unread'],
    ['favourites', 'Favourites'],
    ['groups', 'Groups'],
    ['channels', 'Channels'],
    ...c.favouriteDepartments.map((d): [string, string] => [`dept:${d}`, d]),
    ...c.chatLists.map((l): [string, string] => [`list:${l.id}`, l.name]),
  ];
  const run = (fn: () => void) => {
    try {
      fn();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    }
  };
  const online = c.status === 'online';
  // Quotations: in the menu when the company's CNC MES is connected and I have the right (asked again when back online)
  const [quotesOn, setQuotesOn] = useState(false);
  useEffect(() => {
    if (!online) return;
    client.getQuoteAccess().then((a) => setQuotesOn(a.connected && a.allowed), () => setQuotesOn(false));
  }, [online, c.isAdmin]);
  const statusColor = c.banned ? colors.danger : online ? colors.online : c.status === 'connecting' ? '#f79009' : colors.danger;

  return (
    <View style={s.screen}>
      <Header
        title={
          archived ? (
            <Text style={[s.title, { fontSize: 22, fontWeight: '700' }]}>Archived</Text>
          ) : (
            <CompanyBadge
              navigate={navigate}
              subtitle={
                (!online || c.banned) && (
                  <View style={[s.row, { gap: 5 }]}>
                    <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: statusColor }} />
                    <Text style={[s.muted, { fontSize: 12, textTransform: 'capitalize' }]}>{c.banned ? 'suspended' : c.status}</Text>
                  </View>
                )
              }
            />
          )
        }
        right={
          <>
            <IconButton icon={Headset} label="Help desk" onPress={() => navigate({ name: 'help' })} />
            {/* Everything else lives in the ⋮ menu, like WhatsApp; the main pages are in the bottom bar. */}
            <IconButton icon={EllipsisVertical} label="Menu" onPress={() => setMore(true)} />
          </>
        }
      />

      {c.banned && (
        <View style={{ paddingHorizontal: 12, paddingTop: 12 }}>
          <Banner kind="error" icon={Ban}>
            Your account is suspended by the admin. You can't send or receive messages.
          </Banner>
        </View>
      )}

      {c.backupNeedsPassword && <BackupPrompt onError={onError} />}

      <View style={[styles.search, { marginTop: 4, marginBottom: 8 }]}>
        <Search size={18} color={colors.faint} />
        <TextInput
          style={styles.searchInput}
          value={filter}
          onChangeText={setFilter}
          placeholder="Search name or department"
          placeholderTextColor={colors.faint}
          autoCapitalize="none"
          autoCorrect={false}
        />
        {!!filter && <IconButton icon={X} label="Clear search" size={18} onPress={() => setFilter('')} />}
      </View>
      {/* The chips scroll sideways; "+ new list" stays outside at the end of the row, always fully visible. */}
      <View style={styles.chipBar}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0, flexShrink: 1 }} contentContainerStyle={styles.chips}>
        {chips.map(([id, label]) => (
          <Pressable
            key={id}
            onPress={() => setView(view === id && id !== 'all' ? 'all' : id)}
            onLongPress={() => id.startsWith('list:') && setEditingList(c.chatLists.find((l) => `list:${l.id}` === id) ?? null)}
            style={[styles.chip, view === id && styles.chipOn]}
          >
            <Text style={[styles.chipText, view === id && { color: colors.accentText }]} numberOfLines={1} maxFontSizeMultiplier={UI_FONT_CAP}>
              {label}
            </Text>
          </Pressable>
        ))}
        {allDepartments.length > 0 && (
          <Pressable onPress={() => setPickDept(true)} style={[styles.chip, !!dept && !c.favouriteDepartments.includes(dept) && styles.chipOn, s.row, { gap: 4 }]}>
            <Text style={[styles.chipText, !!dept && !c.favouriteDepartments.includes(dept) && { color: colors.accentText }]} numberOfLines={1} maxFontSizeMultiplier={UI_FONT_CAP}>
              {dept && !c.favouriteDepartments.includes(dept) ? dept : 'Department'}
            </Text>
            <ChevronDown size={14} color={colors.muted} />
          </Pressable>
        )}
        {activeList && (
          <Pressable onPress={() => setEditingList(activeList)} style={[styles.chip, s.row, { gap: 4 }]} accessibilityLabel="Change this list">
            <Pencil size={14} color={colors.muted} />
          </Pressable>
        )}
      </ScrollView>
        <Pressable
          onPress={() => setEditingList('new')}
          hitSlop={6}
          style={[styles.chip, styles.chipAdd]}
          accessibilityLabel="New list"
        >
          <Plus size={16} color={colors.text2} />
        </Pressable>
      </View>
      {editingList && (
        <ChatListEditor
          list={editingList === 'new' ? undefined : editingList}
          onToast={onError}
          onClose={(saved) => {
            setEditingList(null);
            if (saved) setView(`list:${saved.id}`);
            else if (view.startsWith('list:') && !client.chatLists.some((l) => `list:${l.id}` === view)) setView('all');
          }}
        />
      )}

      {view === 'groups' && c.isAdmin && online && (
        <Pressable onPress={() => navigate({ name: 'admin' })} style={[s.row, { gap: 14, paddingHorizontal: 22, paddingVertical: 12 }]}>
          <UsersRound size={20} color={colors.accent} />
          <Text style={[s.textStrong, { color: colors.accent, flex: 1 }]}>New group (Admin &gt; Groups)</Text>
        </Pressable>
      )}
      {pickDept && (
        <Sheet
          title="Chats with people of a department"
          onClose={() => setPickDept(false)}
          actions={[
            ...allDepartments.map((d) => ({ icon: Building2, label: d, onPress: () => setView(`dept:${d}`) })),
            ...(dept
              ? [
                  c.favouriteDepartments.includes(dept)
                    ? { icon: StarOff, label: `Remove "${dept}" from the chips`, onPress: () => void client.favouriteDepartment(dept, false) }
                    : { icon: Star, label: `Keep "${dept}" as a chip`, onPress: () => void client.favouriteDepartment(dept, true) },
                ]
              : []),
          ]}
        />
      )}

      {lockedView ? (
        <Pressable onPress={() => setLockedView(false)} style={[s.row, { gap: 10, paddingHorizontal: 16, paddingVertical: 12 }]}>
          <ChevronLeft size={20} color={colors.accent} />
          <Text style={[s.textStrong, { color: colors.accent }]}>Locked chats</Text>
        </Pressable>
      ) : (
        !archived &&
        lockedCount > 0 && (
          <Pressable onPress={() => setAskPin(true)} style={[s.row, { gap: 14, paddingHorizontal: 22, paddingVertical: 12 }]}>
            <Lock size={20} color={colors.muted} />
            <Text style={[s.textStrong, { flex: 1 }]}>Locked chats</Text>
            <Text style={s.muted}>{lockedCount}</Text>
          </Pressable>
        )
      )}
      {lockedView ? null : archived ? (
        <Pressable onPress={() => setArchived(false)} style={[s.row, { gap: 10, paddingHorizontal: 16, paddingVertical: 12 }]}>
          <ChevronLeft size={20} color={colors.accent} />
          <Text style={[s.textStrong, { color: colors.accent }]}>Archived chats</Text>
        </Pressable>
      ) : (
        c.archivedCount > 0 && (
          <Pressable onPress={() => setArchived(true)} style={[s.row, { gap: 14, paddingHorizontal: 22, paddingVertical: 12 }]}>
            <Archive size={20} color={colors.muted} />
            <Text style={[s.textStrong, { flex: 1 }]}>Archived</Text>
            <Text style={s.muted}>{c.archivedCount}</Text>
          </Pressable>
        )
      )}
      <FlatList
        data={sorted}
        keyExtractor={(n) => n}
        contentContainerStyle={{ paddingBottom: 24, flexGrow: 1 }}
        ListEmptyComponent={
          q || archived ? (
            <View style={[s.center, { gap: 8 }]}>
              <Text style={s.title}>{archived && !q ? 'No archived chats' : 'No chats match'}</Text>
            </View>
          ) : view !== 'all' ? (
            <View style={[s.center, { gap: 8, padding: 24 }]}>
              <Text style={[s.muted, { textAlign: 'center' }]}>
                {view === 'favourites' ? 'No favourites yet: long-press a chat > Add to favourites' : 'No chats here'}
              </Text>
            </View>
          ) : (
            // First login: show everyone at once, no need to search for names.
            <DirectoryList embedded onOpen={(u) => void openDirectChat(u, navigate, onError)} />
          )
        }
        renderItem={({ item: key }) => {
          const last = c.lastMessage(key);
          const unread = c.getUnread(key);
          const group = isGroupKey(key);
          const typing = typingText(c.getTyping(key), group);
          const who = last ? (last.outgoing ? 'You: ' : group && last.from ? `${client.displayName(last.from)}: ` : '') : '';
          const draft = c.hasDraft(key) ? c.getDraft(key) : '';
          const preview = draft
            ? `Draft: ${draft}`
            : last
            ? who + (last.deleted ? 'Message deleted' : MessengerClient.preview(last))
            : group
              ? `${c.groupOf(key)?.members.length ?? 0} members`
              : 'No messages yet';
          return (
            <Pressable
              onPress={() => navigate({ name: 'chat', peer: key })}
              onLongPress={() => setActing(key)}
              style={({ pressed }) => [styles.item, pressed && { backgroundColor: colors.hover }]}
            >
              {group ? <ChatAvatar chatKey={key} size={50} /> : <AvatarTap user={key} size={50} navigate={navigate} onToast={onError} />}
              <View style={styles.itemBody}>
                <View style={[s.row, { gap: 8 }]}>
                  <Text style={[s.textStrong, { flex: 1, fontSize: 16 }]} numberOfLines={1}>
                    {c.chatTitle(key)}
                  </Text>
                  {last && (
                    <Text style={[s.muted, { fontSize: 12 }, unread > 0 && { color: colors.ok, fontWeight: '600' }]}>
                      {shortTime(last.ts)}
                    </Text>
                  )}
                </View>
                <View style={[s.row, { gap: 8, marginTop: 3 }]}>
                  <Text
                    style={[
                      s.muted,
                      { flex: 1, fontSize: 14 },
                      unread > 0 && { color: colors.text2 },
                      !!typing && { color: colors.ok, fontWeight: '500' },
                    ]}
                    numberOfLines={1}
                  >
                    {typing || preview}
                  </Text>
                  {c.isMuted(key) && <BellOff size={15} color={colors.faint} />}
                  {c.isPinned(key) && <Pin size={15} color={colors.faint} />}
                  {c.mentionsMe(key) && (
                    <View style={[styles.badge, { minWidth: 22 }]}>
                      <Text style={{ color: '#fff', fontSize: 12, fontWeight: '700' }}>@</Text>
                    </View>
                  )}
                  {unread > 0 && (
                    <View style={[styles.badge, c.isMuted(key) && { backgroundColor: colors.faint }]}>
                      <Text style={{ color: '#fff', fontSize: 11.5, fontWeight: '700' }}>{unread}</Text>
                    </View>
                  )}
                </View>
              </View>
            </Pressable>
          );
        }}
      />
      {all.length > 0 && (
        <Pressable
          onPress={() => navigate({ name: 'contacts' })}
          accessibilityLabel="New chat"
          style={({ pressed }) => [styles.fab, pressed && { opacity: 0.85 }]}
        >
          <MessageSquarePlus size={24} color="#fff" />
        </Pressable>
      )}
      {acting && (
        <Sheet
          title={c.chatTitle(acting)}
          onClose={() => setActing(null)}
          actions={[
            c.isPinned(acting)
              ? { icon: PinOff, label: 'Unpin', onPress: () => run(() => client.pinChat(acting, false)) }
              : { icon: Pin, label: 'Pin to top', onPress: () => run(() => client.pinChat(acting, true)) },
            c.isFavourite(acting)
              ? { icon: StarOff, label: 'Remove from favourites', onPress: () => run(() => client.favouriteChat(acting, false)) }
              : { icon: Star, label: 'Add to favourites', onPress: () => run(() => client.favouriteChat(acting, true)) },
            c.isArchived(acting)
              ? { icon: ArchiveRestore, label: 'Unarchive', onPress: () => run(() => client.archiveChat(acting, false)) }
              : { icon: Archive, label: 'Archive', onPress: () => run(() => client.archiveChat(acting, true)) },
            c.isLocked(acting)
              ? { icon: LockOpen, label: 'Unlock chat', onPress: () => toggleChatLock(acting) }
              : { icon: Lock, label: 'Lock chat', onPress: () => toggleChatLock(acting) },
            ...(c.isMuted(acting)
              ? [{ icon: Bell, label: 'Unmute', onPress: () => run(() => client.muteChat(acting, 0)) }]
              : [
                  { icon: BellOff, label: 'Mute for 8 hours', onPress: () => run(() => client.muteChat(acting, 8 * 3600_000)) },
                  { icon: BellOff, label: 'Mute for 1 week', onPress: () => run(() => client.muteChat(acting, 7 * 86400_000)) },
                  { icon: BellOff, label: 'Mute always', onPress: () => run(() => client.muteChat(acting, Infinity)) },
                ]),
            ...c.chatLists.map((l) =>
              l.chats.includes(acting)
                ? { icon: ListX, label: `Remove from "${l.name}"`, onPress: () => void client.saveChatList({ ...l, chats: l.chats.filter((k) => k !== acting) }) }
                : { icon: ListPlus, label: `Add to "${l.name}"`, onPress: () => void client.saveChatList({ ...l, chats: [...l.chats, acting] }) },
            ),
            // Like WhatsApp's "Delete chat": the messages go and the chat leaves the list until someone writes again.
            c.canClearHistory
              ? {
                  icon: Eraser,
                  label: 'Clear chat',
                  onPress: () =>
                    Alert.alert('Clear chat', `Clear ${c.chatTitle(acting)}? All its messages are deleted from this phone and it leaves your chat list until a new message arrives.`, [
                      { text: 'Cancel', style: 'cancel' },
                      { text: 'Clear', style: 'destructive', onPress: () => void client.clearAndHideChat(acting) },
                    ]),
                }
              : {
                  icon: Trash2,
                  label: 'Remove from chat list',
                  onPress: () =>
                    Alert.alert('Remove from chat list', `Remove ${c.chatTitle(acting)} from your chat list? The messages are kept and it comes back when a new message arrives.`, [
                      { text: 'Cancel', style: 'cancel' },
                      { text: 'Remove', style: 'destructive', onPress: () => client.hideChat(acting) },
                    ]),
                },
          ]}
        />
      )}
      {more && (
        <Sheet
          onClose={() => setMore(false)}
          actions={[
            ...(c.isAdmin && online
              ? [
                  { icon: ShieldCheck, label: 'Admin panel', onPress: () => navigate({ name: 'admin' }) },
                  { icon: Megaphone, label: 'New announcement', onPress: () => navigate({ name: 'broadcast' }) },
                ]
              : []),
            { icon: Star, label: 'Starred messages', onPress: () => navigate({ name: 'starred' }) },
            { icon: ShoppingBag, label: 'My catalog', onPress: () => navigate({ name: 'catalog' }) },
            ...(quotesOn && online ? [{ icon: FileText, label: 'Quotations', onPress: () => navigate({ name: 'quotes' }) }] : []),
            { icon: Settings, label: 'Settings', onPress: () => navigate({ name: 'settings' }) },
          ]}
        />
      )}
      {askPin && (
        <LockedChatsPrompt
          onClose={() => setAskPin(false)}
          onOpen={() => {
            setAskPin(false);
            setArchived(false);
            setLockedView(true);
          }}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  search: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    margin: 12,
    paddingHorizontal: 14,
    borderRadius: 12,
    backgroundColor: colors.bg,
  },
  searchInput: { flex: 1, color: colors.text, fontSize: 15, paddingVertical: 11 },
  fab: {
    position: 'absolute',
    right: 18,
    bottom: 22,
    width: 58,
    height: 58,
    borderRadius: 18,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 4,
    shadowColor: '#000',
    shadowOpacity: 0.18,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 3 },
  },
  item: { flexDirection: 'row', alignItems: 'center', gap: 14, paddingLeft: 16 },
  chipBar: { flexDirection: 'row', alignItems: 'center', paddingRight: 12, paddingBottom: 8 },
  chips: { gap: 8, paddingLeft: 12, paddingRight: 8, alignItems: 'center' },
  chipAdd: { borderWidth: 1, borderStyle: 'dashed', borderColor: colors.lineStrong, backgroundColor: 'transparent', paddingHorizontal: 10, flexShrink: 0 },
  chip: { paddingHorizontal: 14, paddingVertical: 7, borderRadius: 18, backgroundColor: colors.bg },
  chipOn: { backgroundColor: colors.accentSoft },
  chipText: { color: colors.text2, fontSize: 13.5, fontWeight: '600' },
  itemBody: {
    flex: 1,
    paddingVertical: 14,
    paddingRight: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.line,
  },
  badge: {
    minWidth: 22,
    height: 22,
    borderRadius: 11,
    paddingHorizontal: 6,
    // Unread counts are green, like WhatsApp.
    backgroundColor: colors.ok,
    alignItems: 'center',
    justifyContent: 'center',
  },
});

/** Signed in from before chat backups existed: one password entry turns the backup on (chats then follow to any device). */
function BackupPrompt({ onError }: { onError: (m: string) => void }) {
  const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await client.enableBackup(pw);
      onError('Chat backup is on: your chats now follow you to every device');
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <View style={{ margin: 12, marginBottom: 0, gap: 8 }}>
      <Banner kind="warn">Turn on chat backup so your chats come back on any device you sign in to. Enter your login password once.</Banner>
      <Field value={pw} onChangeText={setPw} placeholder="Your login password" secureTextEntry />
      <Button variant="primary" title="Turn on chat backup" busy={busy} disabled={!pw} onPress={() => void save()} />
    </View>
  );
}