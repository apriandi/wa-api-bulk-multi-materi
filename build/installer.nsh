; Electron Builder custom NSIS hooks
; MARIADB_DATA dan AUTH di AppData tetap dipertahankan secara default.

!macro customUnInstall
  MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 \
    "Hapus juga folder data MariaDB aplikasinya?$\r$\n$\r$\nLokasi: $APPDATA\WA API Bulk Multi Materi\mariadb-data$\r$\n$\r$\nJika YA, seluruh database aplikasi akan ikut terhapus." \
    /SD IDNO \
    IDYES removeMariaDbData IDNO skipMariaDbData

  removeMariaDbData:
    RMDir /r "$APPDATA\WA API Bulk Multi Materi\mariadb-data"
    Delete "$APPDATA\WA API Bulk Multi Materi\db-migration-success.json"

  skipMariaDbData:
  MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 \
    "Hapus juga sesi WhatsApp folder auth?$\r$\n$\r$\nLokasi: $APPDATA\WA API Bulk Multi Materi\auth$\r$\n$\r$\nJika YA, WhatsApp harus scan QR lagi setelah instalasi ulang." \
    /SD IDNO \
    IDYES removeAuthData IDNO skipAuthData

  removeAuthData:
    RMDir /r "$APPDATA\WA API Bulk Multi Materi\auth"

  skipAuthData:
!macroend
