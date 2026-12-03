import json

class DataService:
    def __init__(self, filepath: str):
        self.filepath = filepath

    def load_data(self):
        try:
            with open(self.filepath, 'r') as f:
                return json.load(f)
        except FileNotFoundError:
            return {}
