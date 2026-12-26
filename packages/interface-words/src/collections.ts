// Words for a workspace's transactional Collections on the phone: Home's Collections, a Collection's records and one
// record. The desktop's where it has them (file named beside each); the rest are the phone's.
// Strings with names or counts are functions, so no app builds a sentence from pieces.

export const collectionWords = {
  collections: "Collections",
  collectionsFailed: (workspace: string) => `dohc could not read the Collections in ${workspace}.`,

  // CollectionPage.tsx
  collectionFailed: "dohc could not load this Collection.",
  // TransactionalCollectionPage.tsx
  recordsFailed: (table: string) => `dohc could not load ${table}.`,
  noRecords: "No records yet.",
  // A record with no name. RecordPanel.tsx and BoardView.tsx.
  untitledRecord: "Untitled",
  // CollectionResourceInputs.tsx, for a file whose name the server doesn't have.
  attachedFile: "Attached file",

  // A change to a record's field. transactionalWriteQueue.ts and TransactionalCollectionPage.tsx.
  notConfirmed: "dohc could not confirm this change.",
  deleteServerUpdate: "This server needs an update before you can delete records.",
  refused: (reason: string) => `The Collection refused this change. ${reason}`,
  rulesChanged:
    "The Collection's rules changed before dohc confirmed this change. Check the record, then make the change again.",
  // The phone's, for a change it keeps until it saves.
  /** Under a new record that may have saved, before the person enters it again. */
  mayBeInList: "This may already be in the list. Check before adding it again.",
  mayHaveSaved: "It may have saved. Check the record before you enter this again.",
  rulesReplaced: "The Collection's rules changed before dohc confirmed this change.",
  historyChanged:
    "This Collection was restored, or its server changed, before dohc confirmed this change, so dohc can't check whether it saved.",
  correctionNotKept:
    "dohc could not save your correction on this phone, so it didn't send it. Try again.",
  otherVersionKept: "This is the version of the change this phone kept. dohc hasn't sent it again.",
  changeCopyUnread:
    "dohc could not check this phone's copy of this change, so it didn't send it. Try again.",
  notSentSigningOut:
    "dohc didn't finish signing out, so it didn't send this change. Copy it before you sign out again.",
  changeNotDeleted: "dohc could not delete this change from this phone. Try again.",
  keepOpen: "This phone hasn't kept this change. Keep dohc open until it saves.",
  keepOpenFile: "This phone doesn't keep changes with files. Keep dohc open until it saves.",
  keptUnread: "dohc could not read the changes to Collections kept on this phone.",
  sendUncheckedTitle: "Send this change again?",
  sendUncheckedBody:
    "dohc can't check whether this Collection was restored since you made this change. If it was, the change could be made twice.",
  earlierChange:
    "This phone still holds an earlier change to this record. Copy what you entered, then go back and finish or discard that one first.",
  changedRecordGone:
    "This record is no longer in the list. You can still copy or discard your change.",
  changeSettled:
    "The unsent change you were editing was saved or discarded, so nothing was sent. Go back and open the field again.",
  recordDiscarded:
    "This unsent record was discarded, so nothing was sent. Start a new record to add it.",
  otherRecordSaving: "dohc is still saving another new record. Try again in a moment.",
  saveRestoredTitle: "Save this change?",
  saveRestoredBody:
    "This Collection was restored, or its server changed, since you made this change. Check that it still belongs on this record.",
  addRestoredTitle: "Add this record?",
  addRestoredBody:
    "This Collection was restored, or its server changed, since you started this record. Check that the record still belongs in it.",
  saveUncheckedBody:
    "dohc can't check whether this Collection was restored since you made this change. Check that the change still belongs on this record.",
  addUncheckedBody:
    "dohc can't check whether this Collection was restored since you started this record. Check that the record still belongs in it.",
  addAgain: "Add again",
  copy: "Copy",
  openRecordOf: "Open record",
  undoLastEdit: "Undo last edit",
  // TransactionalCollectionPage.tsx
  clearValue: "Clear value",
  newRecord: "New record",
  // DeleteCollectionRecordDialog.tsx's button; its title and body are the phone's.
  deleteRecord: "Delete record",
  deleteRecordTitle: "Delete this record?",
  deleteRecordBody: "This can't be undone.",

  // The phone's.
  /**
   * Why a Collection can't open when a storage limit, a full disk or a failed disk check stops it. The phone isn't told
   * which, so this names no fix that only helps with one. Follows `collectionFailed` or `recordsFailed`.
   */
  storageFull:
    "The server could not set aside enough storage to open it. Ask whoever runs the server for help.",
  /** A table whose Collection has no operation that reads it. */
  noRead: (table: string) => `Nothing in this Collection reads ${table}'s records.`,
  recordMissing: "dohc could not find this record. Go back and open it again.",
  checked: "Checked",
  notChecked: "Not checked",
  /** A record whose version the server answered as newer than the one the phone read. */
  recordChanged: "This record changed since this phone read it.",
  reload: "Reload",
  save: "Save",
  saving: "Saving",
  create: "Create",
  done: "Done",
  clear: "Clear",
  remove: "Remove",
  searchRecords: "Search",
  searchField: (name: string) => `Search ${name}`,
  clearSearch: "Clear search",
  noMatches: "No records match your search.",
  queryUnsupported: "This Collection does not support search or sort.",
  searchUnsupported: "This Collection does not support search.",
  sort: "Sort",
  sortBy: "Sort by",
  title: "Title",
  defaultOrder: "Default order",
  reverseOrder: "Reverse order",
  sortedBy: (field: string, ascending: boolean) =>
    `Sorted by ${field}, ${ascending ? "ascending" : "descending"}`,
  /** The views the phone adds to a document Collection's saved ones. */
  list: "List",
  searchFor: (text: string) => `“${text}”`,
  filterCount: (count: number) => (count === 1 ? "1 filter" : `${count} filters`),
  savedBoard: (field: string) => `Board by ${field} · Shown as a list`,
  savedCalendar: (field: string) => `Calendar by ${field} · All dates in a list`,
  emptyValue: "Empty",
  resetView: "Reset view",
  viewUnavailable: "This saved view is unavailable. Check its fields and filters on desktop.",
  noViewMatches: "No records match this view.",
  board: "Board",
  calendar: "Calendar",
  /** A board's lane for records without a value. */
  noValueFor: (field: string) => `No ${field}`,
  noDate: "No date",
  todayOn: (day: string) => `Today, ${day}`,
  filter: "Filter",
  filterBy: "Filter by",
  clearFilter: "Clear filter",
  filteredBy: (field: string, value: string) => `${field}: ${value}`,
  noFilterMatches: "No records match this filter.",
  /** Above records the phone sorted or grouped after reading only some of them. */
  firstRecords: (count: number, limit: number) =>
    `Showing only the ${count} records read, and there are more. The phone reads ${limit} records to sort or group, or more if you scrolled further.`,
  /** Above a filter that read only some of the records. */
  filteredFirst: (count: number, limit: number) =>
    `Filtered only the ${count} records read, and there are more. The phone reads ${limit} records to filter, or more if you scrolled further.`,
  /** Below records the phone sorted, grouped or filtered while more are unread: reads the next page of them. */
  readMore: (count: number) => `Read ${count} more`,
  /** Above a search that read only the first records. */
  searchedFirst: (limit: number) => `Searched only the first ${limit} records, and there are more.`,
  openRecord: (name: string) => `Open ${name}`,
  edit: "Edit",
  chooseRecord: "Choose record",
  chooseRecords: "Choose records",
  chooseDate: "Choose date",
  findFailed: (name: string) => `dohc could not find records for ${name}.`,
  enterField: (name: string) => `Enter ${name}.`,
  chooseField: (name: string) => `Choose ${name}.`,
  enterNumber: "Enter a number.",
  enterUrl: "Enter a web address.",
  tooManyRelations: "Choose up to 100 related records.",
  required: "Required",
  newCollection: "New Collection",
  collectionNamePlaceholder: "Collection name",
  collectionNameRequired: "Enter a Collection name.",
  invalidCollectionName: "That Collection name cannot be used here.",
  folderOccupied: "A folder or file with that name already exists.",
  recordExists: "A record with that name already exists.",
  couldntCreateCollection: "dohc could not create this Collection.",
  couldntCreateRecord: "dohc could not create this record.",
  recordNamePlaceholder: "Record name",
  recordNameRequired: "Enter a record name.",
  invalidRecordName: "That record name cannot be used here.",
  emptyProperty: "Empty",
  editPropertyFailed: "dohc could not update this property.",
  /** Phone: the file a property edit was opened on is gone, and another is at its path. */
  propertyFileReplaced: "This change wasn't saved, because the file was replaced.",
  recordLinksFailed: "dohc could not find the records this page links to.",
  propertyRefused: "This property cannot be edited here.",
  creating: "Creating…",
  actionsFor: (name: string) => `Actions for ${name}`,
  chooseFile: "Choose file",
  replaceFile: "Replace file",
  openAttachment: "Open file",
  uploadingAttachment: "Uploading…",
  attachmentTooLarge: "Attachments can be up to 100 MiB. Choose a smaller file.",
  attachmentEmpty: "Empty files cannot be attached. Choose a file with content.",
  attachmentUploadFailed: "dohc could not upload this attachment.",
} as const;
