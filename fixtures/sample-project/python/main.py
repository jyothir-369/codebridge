import sys
from utils import helper_function
from models import User

def main():
    print("Starting python service...")
    # TODO: connect to database
    user = User(name="Alice", age=30)
    print(helper_function(user.name))

if __name__ == "__main__":
    main()
