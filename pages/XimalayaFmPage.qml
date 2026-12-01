pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls.Basic
import QtQuick.Layouts
import EchoMusic.Shell
import EchoMusic.Theme
import EchoMusic.Controls
import EchoMusic.PluginSdk 1.0

// 喜马拉雅电台插件页：目录与收藏只读绑定 plugin.ui.state（entry.mjs 发布，
// xmBrowse 只含当前激活页签/省份的电台列表），播放/收藏/搜索动作经
// plugin.executeCommand 交回插件入口执行；播放状态直接读宿主播放器快照
// （sourceId 被宿主限定为 ximalaya-fm/station/<电台id>）。
Item {
    id: root

    required property EchoPluginContext plugin
    required property RouteContext context
    readonly property bool pageActive: context.active && plugin.active
    objectName: "ximalayaFmPage"

    // ---------- 插件发布的只读状态 ----------
    readonly property var xmMeta: plugin.ui.state.xmMeta || null
    readonly property var xmBrowse: plugin.ui.state.xmBrowse || null
    readonly property var xmSaved: plugin.ui.state.xmSaved || []
    readonly property var xmSearch: plugin.ui.state.xmSearch || null

    readonly property var categories: xmMeta && xmMeta.categories ? xmMeta.categories : []
    readonly property var provinces: xmMeta && xmMeta.provinces ? xmMeta.provinces : []
    readonly property string provincesState: xmMeta && xmMeta.provinceState ? String(xmMeta.provinceState) : "idle"
    readonly property bool refreshing: !!(xmMeta && xmMeta.refreshing)

    // 页签序列：国家台 / 分类… / 网络台 / 省市台（与旧版插件一致）
    readonly property var tabs: {
        const list = [
            {
                key: "type:1",
                name: qsTr("国家台")
            }
        ];
        for (let i = 0; i < categories.length; i++)
            list.push({
                key: "cat:" + String(categories[i].id),
                name: String(categories[i].name)
            });
        list.push({
            key: "type:3",
            name: qsTr("网络台")
        });
        list.push({
            key: "province",
            name: qsTr("省市台")
        });
        return list;
    }

    // 当前激活选择（页签或省份），由 entry.mjs 权威发布
    readonly property string browseKey: xmBrowse ? String(xmBrowse.key) : ""
    readonly property string browseProvinceCode: xmBrowse && xmBrowse.provinceCode ? String(xmBrowse.provinceCode) : ""
    readonly property string browseName: xmBrowse && xmBrowse.name ? String(xmBrowse.name) : ""
    readonly property string browseSubtitle: xmBrowse && xmBrowse.subtitle ? String(xmBrowse.subtitle) : qsTr("喜马拉雅电台")
    readonly property bool browseLoading: !!(xmBrowse && xmBrowse.loading)
    readonly property var browseStations: xmBrowse && xmBrowse.stations ? xmBrowse.stations : []
    // 已进入省市台容器但还没选省份：此时空列表是预期状态，提示用户选省份
    readonly property bool provincePending: browseKey === "province" && browseProvinceCode === ""

    // 搜索（入口侧全量索引过滤后发布）
    readonly property var searchResults: xmSearch && xmSearch.results ? xmSearch.results : []
    readonly property bool searchDone: !!(xmSearch && xmSearch.done)
    readonly property string searchedKeyword: xmSearch && xmSearch.keyword ? String(xmSearch.keyword) : ""
    readonly property bool searchTruncated: !!(xmSearch && xmSearch.truncated)

    // ---------- 播放状态（宿主播放器快照） ----------
    readonly property string sourcePrefix: "ximalaya-fm/station/"
    readonly property string playingId: {
        const track = plugin.player.snapshot.track;
        const sourceId = track && track.sourceId ? String(track.sourceId) : "";
        return sourceId.indexOf(sourcePrefix) === 0 ? sourceId.substring(sourcePrefix.length) : "";
    }
    readonly property bool playing: !!plugin.player.snapshot.playing

    // ---------- 本地浏览状态 ----------
    property string regionFilter: ""
    property string searchInput: ""

    // 当前页签内电台列表 + 防抖后的筛选
    readonly property var filteredStations: {
        const kw = regionFilter.trim();
        if (!kw)
            return browseStations;
        const out = [];
        for (let i = 0; i < browseStations.length; i++)
            if (String(browseStations[i].title).indexOf(kw) >= 0)
                out.push(browseStations[i]);
        return out;
    }

    // 筛选占位文案：省市台显示省名，其余显示页签名
    readonly property string filterPlaceholder: {
        if (browseKey === "province" && browseProvinceCode !== "") {
            for (let i = 0; i < provinces.length; i++)
                if (String(provinces[i].code) === browseProvinceCode)
                    return qsTr("筛选 %1 电台...").arg(String(provinces[i].name));
        }
        return browseName !== "" ? qsTr("筛选%1电台...").arg(browseName) : qsTr("筛选电台...");
    }

    // 发动作命令：结果由 entry.mjs 经 toast 与 ui.state 反馈
    function fire(name, args) {
        plugin.executeCommand(name, args || {});
    }
    // 点卡切换：正在播放则停止，否则播放（沿旧版行为）
    function playToggle(stationId) {
        if (playingId === stationId && playing)
            fire("station.stop");
        else
            fire("station.play", {
                "id": stationId
            });
    }
    // 搜索结果点击：先收藏再播放（沿旧版 addAndPlay 行为）
    function addAndPlay(stationId) {
        fire("station.save", {
            "id": stationId
        });
        playToggle(stationId);
    }
    function isSaved(stationId) {
        for (let i = 0; i < xmSaved.length; i++)
            if (xmSaved[i].id === stationId)
                return true;
        return false;
    }
    function clearFilter() {
        regionFilter = "";
        filterField.text = "";
    }

    // ---------- 面板容器 ----------
    component Panel: Rectangle {
        radius: Theme.cardRadius
        color: Theme.card
        border.color: Theme.subtleBorder
        border.width: 1
    }

    // 图标动作按钮：命中态用实心底色，其余悬停提亮
    component IconButton: Rectangle {
        id: iconButton

        property string glyph: ""
        property color tint: Theme.secondaryText
        property bool filled: false
        signal clicked

        implicitWidth: 30
        implicitHeight: 30
        radius: 10
        color: filled ? Theme.accent : (mouse.containsMouse ? Theme.withAlpha(Theme.accent, 0.18) : Theme.withAlpha(Theme.accent, 0.12))
        EchoIcon {
            anchors.centerIn: parent
            name: iconButton.glyph
            color: iconButton.filled ? Theme.accentForeground : iconButton.tint
            width: 16
            height: 16
        }
        MouseArea {
            id: mouse
            anchors.fill: parent
            hoverEnabled: true
            cursorShape: Qt.PointingHandCursor
            onClicked: iconButton.clicked()
        }
    }

    // 文本按钮（搜索）
    component TextButton: Rectangle {
        id: textButton

        property string text: ""
        signal clicked

        implicitWidth: textLabel.implicitWidth + 28
        implicitHeight: 34
        radius: Theme.itemRadius
        color: mouse.containsMouse ? Theme.withAlpha(Theme.accent, 0.88) : Theme.accent
        Label {
            id: textLabel
            anchors.centerIn: parent
            text: textButton.text
            font: Theme.font(13, Theme.semiboldWeight)
            color: Theme.accentForeground
        }
        MouseArea {
            id: mouse
            anchors.fill: parent
            hoverEnabled: true
            cursorShape: Qt.PointingHandCursor
            onClicked: textButton.clicked()
        }
    }

    // 输入框统一外观
    component Field: TextField {
        id: field

        selectByMouse: true
        font: Theme.font(13, Theme.regularWeight)
        color: Theme.text
        placeholderTextColor: Theme.withAlpha(Theme.secondaryText, 0.8)
        background: Rectangle {
            radius: Theme.itemRadius
            color: Theme.elevated
            border.color: field.activeFocus ? Theme.accent : Theme.subtleBorder
            border.width: 1
        }
    }

    // 空态/加载态提示行
    component Hint: Label {
        horizontalAlignment: Text.AlignHCenter
        font: Theme.font(13, Theme.regularWeight)
        color: Theme.secondaryText
    }

    // 页签/省份胶囊按钮
    component PillButton: Rectangle {
        id: pill

        property string text: ""
        property bool active: false
        signal clicked

        implicitWidth: pillLabel.implicitWidth + 24
        implicitHeight: 32
        radius: 10
        color: active ? Theme.withAlpha(Theme.accent, 0.14) : Theme.hover
        border.color: active ? Theme.accent : "transparent"
        border.width: 1
        Label {
            id: pillLabel
            anchors.centerIn: parent
            text: pill.text
            font: Theme.font(12, Theme.boldWeight)
            color: pill.active ? Theme.accent : Theme.secondaryText
        }
        MouseArea {
            anchors.fill: parent
            hoverEnabled: true
            cursorShape: Qt.PointingHandCursor
            onClicked: pill.clicked()
        }
    }

    // ---------- 电台卡片 ----------
    // 卡片整体点击 = 播放/停止；右侧按钮为 MouseArea 子层，点击不会冒泡到卡片
    component StationCard: Rectangle {
        id: card

        property var station: null
        property string subtitle: qsTr("喜马拉雅电台")
        property bool showHeart: true
        property bool showRemove: false
        // active：命中当前播放电台（无论播放/暂停）
        property bool active: false
        signal actionClicked
        signal heartClicked
        signal removeClicked

        implicitHeight: 72
        radius: Theme.cardRadius
        color: mouse.containsMouse && !mouse.pressed ? Theme.rowHover : Theme.elevated
        border.color: active ? Theme.accent : Theme.subtleBorder
        border.width: 1
        // 卡片级点击层必须先于内容声明：后声明的按钮 MouseArea 才能盖在
        // 它之上接收红心/播放点击，其余区域点击交给卡片播放切换
        MouseArea {
            id: mouse
            anchors.fill: parent
            hoverEnabled: true
            cursorShape: Qt.PointingHandCursor
            onClicked: card.actionClicked()
        }
        RowLayout {
            anchors.fill: parent
            anchors.leftMargin: 16
            anchors.rightMargin: 12
            spacing: 14
            EchoCover {
                Layout.preferredWidth: 44
                Layout.preferredHeight: 44
                source: card.station && card.station.cover ? String(card.station.cover) : ""
                cornerRadius: 12
                placeholderGlyph: "radio"
                coverAlt: card.station ? String(card.station.title || "") : ""
            }
            ColumnLayout {
                Layout.fillWidth: true
                Layout.alignment: Qt.AlignVCenter
                spacing: 4
                Label {
                    Layout.fillWidth: true
                    text: card.station ? String(card.station.title || "") : ""
                    font: Theme.font(14, Theme.semiboldWeight)
                    color: Theme.text
                    elide: Text.ElideRight
                }
                Label {
                    Layout.fillWidth: true
                    text: card.subtitle
                    font: Theme.font(12, Theme.regularWeight)
                    color: Theme.secondaryText
                    elide: Text.ElideRight
                }
            }
            // 收藏状态
            IconButton {
                visible: card.showHeart
                glyph: root.isSaved(card.station ? String(card.station.id) : "") ? "heart-filled" : "heart"
                tint: root.isSaved(card.station ? String(card.station.id) : "") ? "#ef4444" : Theme.secondaryText
                onClicked: card.heartClicked()
            }
            // 播放/停止
            IconButton {
                glyph: card.active && root.playing ? "player-pause" : "player-play"
                tint: Theme.accent
                filled: card.active
                onClicked: card.actionClicked()
            }
            // 删除收藏（仅我的电台）
            IconButton {
                visible: card.showRemove
                glyph: "x"
                tint: Theme.secondaryText
                onClicked: card.removeClicked()
            }
        }
    }

    // ---------- 页面主体 ----------
    ScrollView {
        anchors.fill: parent
        contentWidth: availableWidth
        ScrollBar.horizontal.policy: ScrollBar.AlwaysOff
        clip: true

        ColumnLayout {
            width: root.width
            spacing: 16

            // 头部：标题 + 刷新目录
            RowLayout {
                Layout.fillWidth: true
                Layout.leftMargin: 32
                Layout.rightMargin: 32
                Layout.topMargin: 24
                Label {
                    text: qsTr("喜马拉雅电台")
                    font: Theme.font(18, Theme.semiboldWeight)
                    color: Theme.text
                }
                Item {
                    Layout.fillWidth: true
                }
                Label {
                    visible: root.refreshing
                    text: qsTr("刷新中…")
                    font: Theme.font(12, Theme.mediumWeight)
                    color: Theme.secondaryText
                }
                IconButton {
                    glyph: "refresh"
                    tint: Theme.secondaryText
                    onClicked: {
                        if (!root.refreshing)
                            root.fire("catalog.refresh");
                    }
                }
            }

            // 搜索电台（入口侧全量索引过滤）
            Panel {
                Layout.fillWidth: true
                Layout.leftMargin: 32
                Layout.rightMargin: 32
                implicitHeight: searchPanel.implicitHeight + 28
                ColumnLayout {
                    id: searchPanel
                    anchors.fill: parent
                    anchors.margins: 14
                    spacing: 12
                    Label {
                        text: qsTr("搜索电台")
                        font: Theme.font(14, Theme.semiboldWeight)
                        color: Theme.secondaryText
                    }
                    RowLayout {
                        Layout.fillWidth: true
                        spacing: 8
                        Field {
                            id: searchField
                            Layout.fillWidth: true
                            placeholderText: qsTr("搜索电台名称...")
                            onTextChanged: root.searchInput = text
                            onAccepted: root.fire("search.run", {
                                "keyword": root.searchInput
                            })
                        }
                        TextButton {
                            text: qsTr("搜索")
                            onClicked: root.fire("search.run", {
                                "keyword": root.searchInput
                            })
                        }
                    }
                    Label {
                        visible: root.searchResults.length > 0
                        text: root.searchResults.length > 0 ? qsTr("搜索结果 (%1)").arg(root.searchResults.length) : ""
                        font: Theme.font(14, Theme.semiboldWeight)
                        color: Theme.secondaryText
                    }
                    ColumnLayout {
                        Layout.fillWidth: true
                        spacing: 8
                        visible: root.searchResults.length > 0
                        Repeater {
                            model: root.searchResults
                            delegate: StationCard {
                                required property var modelData
                                Layout.fillWidth: true
                                station: modelData
                                active: root.playingId === String(modelData.id)
                                onActionClicked: root.addAndPlay(String(modelData.id))
                                onHeartClicked: root.fire("station.toggleFavorite", {
                                    "id": String(modelData.id)
                                })
                            }
                        }
                    }
                    Hint {
                        visible: root.searchTruncated
                        text: qsTr("结果较多，仅显示前 %1 条，可输入更精确的关键词").arg(root.searchResults.length)
                    }
                    Hint {
                        visible: root.searchDone && root.searchedKeyword !== "" && root.searchResults.length === 0
                        text: qsTr("没有找到相关电台（覆盖已加载的分类/国家台/网络台/省市台）")
                    }
                    Hint {
                        visible: !root.searchDone && root.searchResults.length === 0
                        text: qsTr("输入电台名称搜索")
                    }
                }
            }

            // 我的电台（收藏）
            Panel {
                Layout.fillWidth: true
                Layout.leftMargin: 32
                Layout.rightMargin: 32
                implicitHeight: savedPanel.implicitHeight + 28
                ColumnLayout {
                    id: savedPanel
                    anchors.fill: parent
                    anchors.margins: 14
                    spacing: 12
                    Label {
                        text: qsTr("我的电台 (%1)").arg(root.xmSaved.length)
                        font: Theme.font(14, Theme.semiboldWeight)
                        color: Theme.secondaryText
                    }
                    ColumnLayout {
                        Layout.fillWidth: true
                        spacing: 8
                        visible: root.xmSaved.length > 0
                        Repeater {
                            model: root.xmSaved
                            delegate: StationCard {
                                required property var modelData
                                Layout.fillWidth: true
                                station: modelData
                                subtitle: qsTr("我的电台 · 喜马拉雅电台")
                                showHeart: false
                                showRemove: true
                                active: root.playingId === String(modelData.id)
                                onActionClicked: root.playToggle(String(modelData.id))
                                onRemoveClicked: root.fire("station.removeSaved", {
                                    "id": String(modelData.id)
                                })
                            }
                        }
                    }
                    Hint {
                        visible: root.xmSaved.length === 0
                        text: qsTr("暂无收藏，去搜索或分区中添加")
                    }
                }
            }

            // 分区浏览：页签 + 省市台 + 筛选 + 电台列表
            Panel {
                Layout.fillWidth: true
                Layout.leftMargin: 32
                Layout.rightMargin: 32
                Layout.bottomMargin: 32
                implicitHeight: browsePanel.implicitHeight + 28
                ColumnLayout {
                    id: browsePanel
                    anchors.fill: parent
                    anchors.margins: 14
                    spacing: 12

                    // 页签行（换行显示）：沿原插件修复（79d76f3/ca2a332），
                    // 分类过多时换行铺开而非横向滚动，且不显示左侧位置标签
                    Flow {
                        Layout.fillWidth: true
                        spacing: 4
                        Repeater {
                            model: root.tabs
                            delegate: PillButton {
                                required property var modelData
                                text: String(modelData.name)
                                active: root.browseKey === String(modelData.key)
                                onClicked: {
                                    root.clearFilter();
                                    root.fire("catalog.selectTab", {
                                        "key": String(modelData.key)
                                    });
                                }
                            }
                        }
                    }

                    // 省份标签行（仅省市台页签；换行显示），加载/错误提示
                    // 内联在标签行前（与原插件 tag-hint 一致）
                    Flow {
                        Layout.fillWidth: true
                        spacing: 8
                        visible: root.browseKey === "province"
                        Label {
                            visible: root.provincesState === "loading"
                            text: qsTr("省份加载中…")
                            font: Theme.font(12, Theme.regularWeight)
                            color: Theme.secondaryText
                        }
                        Label {
                            visible: root.provincesState === "error"
                            text: qsTr("省份列表加载失败，可点击右上角刷新重试")
                            font: Theme.font(12, Theme.regularWeight)
                            color: Theme.secondaryText
                        }
                        Repeater {
                            model: root.provinces
                            delegate: PillButton {
                                required property var modelData
                                text: String(modelData.name)
                                active: root.browseProvinceCode === String(modelData.code)
                                onClicked: {
                                    root.clearFilter();
                                    root.fire("catalog.selectProvince", {
                                        "code": String(modelData.code)
                                    });
                                }
                            }
                        }
                    }

                    // 页签内筛选（180ms 防抖）
                    Field {
                        id: filterField
                        Layout.fillWidth: true
                        placeholderText: root.filterPlaceholder
                        Timer {
                            id: filterDebounce
                            interval: 180
                            onTriggered: root.regionFilter = filterField.text
                        }
                        onTextChanged: filterDebounce.restart()
                    }

                    // 电台列表
                    ColumnLayout {
                        Layout.fillWidth: true
                        spacing: 8
                        visible: root.filteredStations.length > 0
                        Repeater {
                            model: root.filteredStations
                            delegate: StationCard {
                                required property var modelData
                                Layout.fillWidth: true
                                station: modelData
                                subtitle: root.browseSubtitle
                                active: root.playingId === String(modelData.id)
                                onActionClicked: root.playToggle(String(modelData.id))
                                onHeartClicked: root.fire("station.toggleFavorite", {
                                    "id": String(modelData.id)
                                })
                            }
                        }
                    }
                    Hint {
                        visible: root.browseLoading && root.filteredStations.length === 0 && !root.provincePending
                        text: qsTr("电台加载中…")
                    }
                    Hint {
                        visible: root.provincePending && root.provinces.length > 0
                        text: qsTr("请选择省份查看电台")
                    }
                    Hint {
                        visible: !root.browseLoading && root.filteredStations.length === 0 && root.browseKey !== "" && !root.provincePending
                        text: qsTr("暂无电台")
                    }
                }
            }
        }
    }
}
