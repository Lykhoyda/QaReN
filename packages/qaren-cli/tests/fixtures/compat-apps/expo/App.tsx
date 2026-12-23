import { useState } from 'react';
import {
  Button,
  FlatList,
  Platform,
  SafeAreaView,
  StatusBar,
  Text,
  TextInput,
  View,
} from 'react-native';

// SafeAreaView pads only on iOS; an edge-to-edge Android app draws under the status bar.
const androidTopInset = Platform.OS === 'android' ? (StatusBar.currentHeight ?? 0) : 0;

const rows = Array.from({ length: 14 }, (_, index) => `Row ${index + 1}`);

export default function App() {
  const [taps, setTaps] = useState(0);
  const [name, setName] = useState('');

  return (
    <SafeAreaView style={{ flex: 1 }}>
      <FlatList
        // Android keeps the soft keyboard up after typing; it would cover the footer the plan scrolls to.
        keyboardDismissMode="on-drag"
        data={rows}
        keyExtractor={(row) => row}
        ListHeaderComponent={
          <View style={{ padding: 16, paddingTop: 16 + androidTopInset, gap: 12 }}>
            <Text accessibilityRole="header" style={{ fontSize: 24 }}>
              Compat home
            </Text>
            <Button
              title="Count tap"
              accessibilityLabel="Count tap"
              testID="count-tap"
              onPress={() => setTaps((count) => count + 1)}
            />
            <Text>{`Taps: ${taps}`}</Text>
            <TextInput
              accessibilityLabel="Name field"
              testID="name-field"
              placeholder="Name"
              value={name}
              onChangeText={setName}
              style={{ borderWidth: 1, padding: 8 }}
            />
            <Text>{`Hello ${name || 'nobody'}`}</Text>
          </View>
        }
        renderItem={({ item }) => <Text style={{ padding: 16 }}>{item}</Text>}
        ListFooterComponent={<Text style={{ padding: 16 }}>End of list</Text>}
      />
    </SafeAreaView>
  );
}
