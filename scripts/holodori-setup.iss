#include PayloadMetadata
#ifndef PlannerAppId
#define PlannerAppId "me.holodori.planner.desktop"
#endif

[Setup]
AppId={#PlannerAppId}
AppName=Hololive Dreams Planner
AppVersion={#AppVersion}
AppPublisher=Hololive Dreams Planner
AppCopyright=Game artwork and data © COVER Corporation and QualiArts, Inc.
VersionInfoVersion={#AppVersion}
VersionInfoProductName=Hololive Dreams Planner
VersionInfoCopyright=Game artwork and data © COVER Corporation and QualiArts, Inc.
DefaultDirName={localappdata}\Holodori Planner
DefaultGroupName=Hololive Dreams Planner
DisableProgramGroupPage=yes
UsePreviousSetupType=no
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
SetupIconFile={#ProjectRoot}\src-tauri\icons\icon.ico
UninstallDisplayIcon={app}\holodori-desktop.exe
OutputBaseFilename=Hololive-Dreams-Planner-{#AppVersion}-Windows-x64-Setup
Compression=lzma2/fast
SolidCompression=no
ArchiveExtraction=full
WizardStyle=modern

[Types]
Name: core; Description: "Core app"
Name: full; Description: "Core app and all offline media"
Name: custom; Description: "Choose media packs"; Flags: iscustom

[Components]
Name: core; Description: "Hololive Dreams Planner"; Types: core full custom; Flags: fixed
Name: outfits; Description: "Live2D outfit previews"; Types: full
Name: animations; Description: "Animated card artwork"; Types: full
Name: charts; Description: "Chart artwork"; Types: full
Name: music; Description: "Soundtracks"; Types: full

[Files]
#ifdef PayloadUrl
Source: "{#HostedPayloadIndex}"; DestName: "hosted-payload-index.txt"; Flags: dontcopy
#endif
#ifdef CoreHash
#ifdef PatchMaps
Source: "{#PatchMaps}\*.map"; Flags: dontcopy
#endif
Source: "{#InstalledCoreIndex}"; DestName: "installed-core-index.txt"; Flags: dontcopy
Source: "{code:PayloadPath|core.zip}"; DestDir: "{app}"; ExternalSize: {#CoreBytes}; Flags: external extractarchive recursesubdirs ignoreversion; Check: CorePrepared
#else
Source: "{#ProjectRoot}\src-tauri\target\release\holodori-desktop.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#ProjectRoot}\src-tauri\resources\capture\holodori-account-reader.dll"; DestDir: "{app}\capture"; Flags: ignoreversion
Source: "{#ProjectRoot}\README.md"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#ProjectRoot}\THIRD_PARTY.md"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#ProjectRoot}\licenses\*"; DestDir: "{app}\licenses"; Flags: ignoreversion recursesubdirs
#endif
Source: "{#MediaManifest}"; DestDir: "{app}"; Flags: ignoreversion
Source: "{code:PayloadPath|outfits.zip}"; DestDir: "{app}\outfits"; ExternalSize: {#OutfitsBytes}; Components: outfits; Flags: external extractarchive recursesubdirs ignoreversion; Check: MediaPrepared('outfits')
Source: "{code:PayloadPath|animations.zip}"; DestDir: "{app}\animations"; ExternalSize: {#AnimationsBytes}; Components: animations; Flags: external extractarchive recursesubdirs ignoreversion; Check: MediaPrepared('animations')
Source: "{code:PayloadPath|charts.zip}"; DestDir: "{app}\chart-artwork"; ExternalSize: {#ChartsBytes}; Components: charts; Flags: external extractarchive recursesubdirs ignoreversion; Check: MediaPrepared('charts')
Source: "{code:PayloadPath|music.zip}"; DestDir: "{app}\soundtracks"; ExternalSize: {#MusicBytes}; Components: music; Flags: external extractarchive recursesubdirs ignoreversion; Check: MediaPrepared('music')

[Icons]
Name: "{group}\Hololive Dreams Planner"; Filename: "{app}\holodori-desktop.exe"; WorkingDir: "{app}"; Tasks: startmenuicon; Check: not RestartAfterUpdate
Name: "{userdesktop}\Hololive Dreams Planner"; Filename: "{app}\holodori-desktop.exe"; WorkingDir: "{app}"; Tasks: desktopicon; Check: not RestartAfterUpdate

[Tasks]
Name: startmenuicon; Description: "Create a &Start menu shortcut"; GroupDescription: "Shortcuts"
Name: desktopicon; Description: "Create a &desktop shortcut"; GroupDescription: "Shortcuts"; Flags: unchecked

[UninstallDelete]
Type: filesandordirs; Name: "{app}\outfits"
Type: filesandordirs; Name: "{app}\animations"
Type: filesandordirs; Name: "{app}\chart-artwork"
Type: filesandordirs; Name: "{app}\soundtracks"
Type: files; Name: "{app}\media-source.txt"
Type: files; Name: "{app}\media-packs.latest.json"
Type: files; Name: "{app}\media-packs.latest.bak"
Type: filesandordirs; Name: "{app}\.media-*-stage"
Type: filesandordirs; Name: "{app}\.media-*-previous"

[Run]
Filename: "{code:PayloadPath|WebView2RuntimeInstaller.exe}"; Parameters: "/silent /install"; StatusMsg: "Installing Microsoft Edge WebView2…"; Check: NeedsWebView2
Filename: "{app}\holodori-desktop.exe"; Description: "Launch Hololive Dreams Planner"; Flags: nowait postinstall skipifsilent
Filename: "{app}\holodori-desktop.exe"; Flags: nowait skipifnotsilent; Check: RestartAfterUpdate

[Code]
const
  WebView2Client = 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';

var
  DownloadPage: TDownloadWizardPage;
  PayloadFiles: TStringList;

function OpenUpdateProcess(Access: Cardinal; InheritHandle: Boolean; ProcessId: Cardinal): THandle;
  external 'OpenProcess@kernel32.dll stdcall';
function WaitForSingleObject(Handle: THandle; Milliseconds: Cardinal): Cardinal;
  external 'WaitForSingleObject@kernel32.dll stdcall';
function CloseHandle(Handle: THandle): Boolean;
  external 'CloseHandle@kernel32.dll stdcall';

procedure WaitForPlanner;
var
  UpdatePid: Integer;
  ProcessHandle: THandle;
begin
  UpdatePid := StrToIntDef(ExpandConstant('{param:UPDATEPID|0}'), 0);
  if UpdatePid <= 0 then Exit;
  ProcessHandle := OpenUpdateProcess($00100000, False, UpdatePid);
  if ProcessHandle = 0 then begin
    if DLLGetLastError <> 87 then
      RaiseException('Setup could not check whether the planner closed.');
    Exit;
  end;
  try
    if WaitForSingleObject(ProcessHandle, 15000) <> 0 then
      RaiseException('Close Hololive Dreams Planner before installing the update.');
  finally
    CloseHandle(ProcessHandle);
  end;
end;

function RestartAfterUpdate: Boolean;
begin
  Result := (StrToIntDef(ExpandConstant('{param:UPDATEPID|0}'), 0) > 0) or
    (ExpandConstant('{param:PLANNERUPDATE|0}') = '1');
end;

function InstallMedia: Boolean;
begin
  Result := not RestartAfterUpdate;
end;

function HasWebView2(RootKey: Integer): Boolean;
var
  Version: String;
begin
  Result := RegQueryStringValue(RootKey, WebView2Client, 'pv', Version) and
    (Version <> '') and (Version <> '0.0.0.0');
end;

function NeedsWebView2: Boolean;
begin
  Result := not (HasWebView2(HKLM32) or HasWebView2(HKLM64) or HasWebView2(HKCU32));
end;

function LocalPayload(Name: String): String;
begin
  Result := ExpandConstant('{src}\payload\') + Name;
end;

function PayloadPath(Name: String): String;
var
  Index: Integer;
begin
  Result := LocalPayload(Name);
  if PayloadFiles = nil then Exit;
  Index := PayloadFiles.IndexOf(Name);
  if Index >= 0 then Result := PayloadFiles[Index + 1];
end;

procedure RememberPayload(Name, Path: String);
begin
  PayloadFiles.Add(Name);
  PayloadFiles.Add(Path);
end;

#ifdef CoreHash
function CorePrepared: Boolean;
begin
  Result := (PayloadFiles <> nil) and (PayloadFiles.IndexOf('core.zip') >= 0);
end;

function InstalledCoreMatches: Boolean;
var
  Rows: TArrayOfString;
  I, Sep: Integer;
  Path, Name, Hash: String;
begin
  Result := False;
  if not FileExists(ExpandConstant('{app}\unins000.dat')) then Exit;
  Path := ExpandConstant('{tmp}\installed-core-index.txt');
  if not FileExists(Path) then ExtractTemporaryFile('installed-core-index.txt');
  if not LoadStringsFromFile(Path, Rows) or (GetArrayLength(Rows) = 0) then Exit;
  for I := 0 to GetArrayLength(Rows) - 1 do begin
    Sep := Pos('|', Rows[I]);
    Name := Copy(Rows[I], 1, Sep - 1);
    Hash := Copy(Rows[I], Sep + 1, Length(Rows[I]));
    StringChangeEx(Name, '/', '\', True);
    Path := ExpandConstant('{app}\') + Name;
    if not FileExists(Path) then Exit;
    if CompareText(GetSHA256OfFile(Path), Hash) <> 0 then Exit;
  end;
  Result := True;
end;
#endif

#ifdef PayloadUrl
procedure DownloadPayload(Name, Hash: String);
var
  Index: TStringList;
  Number, Separator, PartCount: Integer;
  Row, PartName, PartHash, Path, PartPath: String;
  OutputStream, InputStream: TFileStream;
begin
  if not FileExists(ExpandConstant('{tmp}\hosted-payload-index.txt')) then
    ExtractTemporaryFile('hosted-payload-index.txt');
  Index := TStringList.Create;
  try
    Index.LoadFromFile(ExpandConstant('{tmp}\hosted-payload-index.txt'));
    Path := ExpandConstant('{tmp}\') + Name;
    OutputStream := TFileStream.Create(Path, fmCreate);
    try
      PartCount := 0;
      DownloadPage.Show;
      try
        for Number := 0 to Index.Count - 1 do begin
          Row := Index[Number];
          if Pos(Name + '|', Row) <> 1 then Continue;
          Delete(Row, 1, Length(Name) + 1);
          Separator := Pos('|', Row);
          PartName := Copy(Row, 1, Separator - 1);
          PartHash := Copy(Row, Separator + 1, Length(Row));
          DownloadPage.Clear;
          DownloadPage.Add('{#PayloadUrl}/' + PartName, PartName, PartHash);
          DownloadPage.Download;
          PartPath := ExpandConstant('{tmp}\') + PartName;
          InputStream := TFileStream.Create(PartPath, fmOpenRead or fmShareDenyWrite);
          try
            OutputStream.CopyFrom(InputStream, 0, 1024 * 1024);
          finally
            InputStream.Free;
          end;
          DeleteFile(PartPath);
          PartCount := PartCount + 1;
        end;
      finally
        DownloadPage.Hide;
      end;
    finally
      OutputStream.Free;
    end;
    if (PartCount = 0) or (CompareText(GetSHA256OfFile(Path), Hash) <> 0) then
      RaiseException(Name + ' failed verification after download.');
    RememberPayload(Name, Path);
  finally
    Index.Free;
  end;
end;
#endif

procedure QueuePayload(Name, Hash: String);
var
  Path, AssetName: String;
begin
  AssetName := ChangeFileExt(Name, '') + '-' + Hash + ExtractFileExt(Name);
  Path := LocalPayload(Name);
  if not FileExists(Path) then Path := LocalPayload(AssetName);
  if FileExists(Path) then begin
    if CompareText(GetSHA256OfFile(Path), Hash) <> 0 then
      RaiseException(Name + ' failed verification. Replace it with the matching payload for this Setup.');
    RememberPayload(Name, Path);
    Exit;
  end;
#ifdef PayloadUrl
  Path := ExpandConstant('{tmp}\') + Name;
  if FileExists(Path) and (CompareText(GetSHA256OfFile(Path), Hash) = 0) then begin
    RememberPayload(Name, Path);
    Exit;
  end;
  DownloadPayload(Name, Hash);
#else
  RaiseException(Name + ' is missing. Keep the payload folder beside Setup for an offline installation.');
#endif
end;

#ifdef PatchedCoreHash
function ApplyCoreDelta(Flags: Int64; Source, Delta, Target: String): BOOL;
  external 'ApplyDeltaW@msdelta.dll stdcall delayload';

#ifdef PatchMaps
{ The embedded recipe selects unchanged ranges of the verified installed
  executable. Windows Delta only processes the gaps. -1 consumes the next
  bytes of the restored stream. The final archive must still match SHA-256. }
procedure CopyRanges(const Rows: TArrayOfString; var I: Integer;
  Original, Changes, Dest: TFileStream);
var
  Row: String;
  Sep, Offset, Count: Integer;
  Input: TFileStream;
begin
  while I < GetArrayLength(Rows) do begin
    Row := Rows[I];
    I := I + 1;
    if (Row = 'target') and (Changes = nil) then Exit;
    Sep := Pos(',', Row);
    if Sep < 2 then RaiseException('Invalid patch range.');
    Offset := StrToInt(Copy(Row, 1, Sep - 1));
    Count := StrToInt(Copy(Row, Sep + 1, Length(Row)));
    if (Offset = -1) and (Changes <> nil) then
      Input := Changes
    else begin
      if (Offset < 0) or (Offset > Original.Size) then RaiseException('Invalid patch offset.');
      Input := Original;
      Input.Position := Offset;
    end;
    if (Count <= 0) or (Count > Input.Size - Input.Position) then
      RaiseException('Invalid patch length.');
    Dest.CopyFrom(Input, Count, 65536);
  end;
  if Changes = nil then RaiseException('Incomplete patch recipe.');
end;

function ApplyRangePatch(Source, PatchName, Target: String): Boolean;
var
  Base, Restored, Recipe: String;
  Rows: TArrayOfString;
  Original, Dest, Changes: TFileStream;
  I: Integer;
begin
  Result := False;
  Recipe := PatchName + '.map';
  ExtractTemporaryFile(Recipe);
  if not LoadStringsFromFile(ExpandConstant('{tmp}\') + Recipe, Rows) then Exit;
  Base := ExpandConstant('{tmp}\core-base.dat');
  Restored := ExpandConstant('{tmp}\core-changes.dat');
  I := 0;
  Original := TFileStream.Create(Source, fmOpenRead or fmShareDenyWrite);
  try
    Dest := TFileStream.Create(Base, fmCreate);
    try
      CopyRanges(Rows, I, Original, nil, Dest);
    finally
      Dest.Free;
    end;
    if not ApplyCoreDelta(0, Base, PayloadPath(PatchName), Restored) then Exit;
    Changes := TFileStream.Create(Restored, fmOpenRead);
    try
      Dest := TFileStream.Create(Target, fmCreate);
      try
        CopyRanges(Rows, I, Original, Changes, Dest);
        Result := Changes.Position = Changes.Size;
      finally
        Dest.Free;
      end;
    finally
      Changes.Free;
    end;
  finally
    Original.Free;
    DeleteFile(Base);
    DeleteFile(Restored);
  end;
end;
#endif

function FindPatchHash(Name: String): String;
var
  Path, Row: String;
  Rows: TArrayOfString;
  I: Integer;
begin
  Result := '';
  Path := ExpandConstant('{tmp}\hosted-payload-index.txt');
  if not FileExists(Path) then ExtractTemporaryFile('hosted-payload-index.txt');
  if not LoadStringsFromFile(Path, Rows) then Exit;
  for I := 0 to GetArrayLength(Rows) - 1 do begin
    Row := Rows[I];
    if Pos(Name + '|', Row) = 1 then begin
      Result := Copy(Row, Length(Row) - 63, 64);
      Exit;
    end;
  end;
end;
#endif

#ifdef CoreHash
procedure QueueCore;
#ifdef PatchedCoreHash
var
  Source, Target, PatchName, PatchHash: String;
  Applied: Boolean;
#endif
begin
  if InstalledCoreMatches then begin
    Log('All installed core files match. Skipping the core transfer.');
    Exit;
  end;
  if FileExists(LocalPayload('core.zip')) or FileExists(LocalPayload('core-{#CoreHash}.zip')) then begin
    QueuePayload('core.zip', '{#CoreHash}');
    Exit;
  end;
#ifdef PatchedCoreHash
  Source := ExpandConstant('{app}\holodori-desktop.exe');
  if FileExists(Source) then begin
    PatchName := 'core-' + Lowercase(GetSHA256OfFile(Source)) + '.patch';
    PatchHash := FindPatchHash(PatchName);
  end;
  if PatchHash <> '' then begin
    Target := ExpandConstant('{tmp}\updated-core.zip');
    if not FileExists(Target) or (CompareText(GetSHA256OfFile(Target), '{#PatchedCoreHash}') <> 0) then begin
      try
        QueuePayload(PatchName, PatchHash);
      except
        if DownloadPage.AbortedByUser then RaiseException(GetExceptionMessage);
        Log('Differential update unavailable. Using the complete core.');
        QueuePayload('core.zip', '{#CoreHash}');
        Exit;
      end;
      if FileExists(Target) then DeleteFile(Target);
      try
#ifdef PatchMaps
        Applied := ApplyRangePatch(Source, PatchName, Target);
#else
        Applied := ApplyCoreDelta(0, Source, PayloadPath(PatchName), Target);
#endif
      except
        Applied := False;
      end;
      if Applied then Applied := CompareText(GetSHA256OfFile(Target), '{#PatchedCoreHash}') = 0;
      if not Applied then begin
        Log('Windows could not reconstruct the verified core. Using the complete core.');
        DeleteFile(Target);
        QueuePayload('core.zip', '{#CoreHash}');
        Exit;
      end;
    end;
    RememberPayload('core.zip', Target);
    Log('Using the verified differential update.');
    Exit;
  end;
#endif
  QueuePayload('core.zip', '{#CoreHash}');
end;
#endif

function HasCurrentMedia(Folder, Hash: String): Boolean;
var
  Directory: String;
  Marker: AnsiString;
  Entry: TFindRec;
begin
  Result := False;
  Directory := ExpandConstant('{app}\') + Folder + '\';
  if not LoadStringFromFile(Directory + '.media-pack-sha256', Marker) then Exit;
  if CompareText(Trim(String(Marker)), Hash) <> 0 then Exit;
  if Folder <> 'animations' then begin
    Result := FileExists(Directory + 'index.json');
  end else if FindFirst(Directory + '*', Entry) then begin
    try
      repeat
        if (Entry.Name <> '.') and (Entry.Name <> '..') and
          FileExists(Directory + Entry.Name + '\full-0.webm') then begin
          Result := True;
          Exit;
        end;
      until not FindNext(Entry);
    finally
      FindClose(Entry);
    end;
  end;
end;

procedure QueueMedia(Component, Folder, Hash: String);
begin
  if WizardIsComponentSelected(Component) and not HasCurrentMedia(Folder, Hash) then
    QueuePayload(Component + '.zip', Hash);
end;

function MediaPrepared(Component: String): Boolean;
begin
  Result := (PayloadFiles <> nil) and (PayloadFiles.IndexOf(Component + '.zip') >= 0);
end;

procedure InitializeWizard;
begin
  PayloadFiles := TStringList.Create;
  DownloadPage := CreateDownloadPage('Downloading selected files',
    'Preparing the planner and any selected downloads.', nil);
  DownloadPage.ShowBaseNameInsteadOfUrl := True;
end;

procedure DeinitializeSetup;
begin
  if PayloadFiles <> nil then PayloadFiles.Free;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  PayloadFiles.Clear;
  try
    WaitForPlanner;
#ifdef CoreHash
    QueueCore;
#endif
    if NeedsWebView2 then QueuePayload('WebView2RuntimeInstaller.exe', '{#WebView2Hash}');
    if InstallMedia then begin
      QueueMedia('outfits', 'outfits', '{#OutfitsHash}');
      QueueMedia('animations', 'animations', '{#AnimationsHash}');
      QueueMedia('charts', 'chart-artwork', '{#ChartsHash}');
      QueueMedia('music', 'soundtracks', '{#MusicHash}');
    end;
  except
    Result := GetExceptionMessage;
  end;
end;

procedure MarkMedia(Component, Folder, Hash: String);
begin
  if not MediaPrepared(Component) then Exit;
  if not SaveStringToFile(ExpandConstant('{app}\') + Folder + '\.media-pack-sha256', Hash, False) then
    RaiseException('Could not record the installed media pack: ' + Component);
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  SourceFolder: TArrayOfString;
begin
  if CurStep <> ssPostInstall then Exit;
  if FileExists(LocalPayload('media-packs.json')) then begin
    SetArrayLength(SourceFolder, 1);
    SourceFolder[0] := ExpandConstant('{src}\payload');
    if not SaveStringsToUTF8File(ExpandConstant('{app}\media-source.txt'), SourceFolder, False) then
      RaiseException('Could not save the media payload location.');
  end;
  if InstallMedia then begin
    MarkMedia('outfits', 'outfits', '{#OutfitsHash}');
    MarkMedia('animations', 'animations', '{#AnimationsHash}');
    MarkMedia('charts', 'chart-artwork', '{#ChartsHash}');
    MarkMedia('music', 'soundtracks', '{#MusicHash}');
  end;
end;
