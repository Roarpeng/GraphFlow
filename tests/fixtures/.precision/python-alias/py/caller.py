import hub
from hub import greet


def run():
    print(hub.greet("alias"))
    print(greet("direct"))
